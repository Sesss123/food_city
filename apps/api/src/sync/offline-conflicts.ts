import { createHash, randomUUID } from "node:crypto";
import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Audit } from "../identity/audit.js";
import { IdentityStore, type Sql } from "../identity/store.js";
import { canAccessBranch, contextOf, type IdentityContext } from "../identity/types.js";

type ConflictStatus = "OPEN" | "ESCALATED" | "RETRY_REQUESTED" | "VOIDED" | "RESOLVED";
type ConflictAction = "REVIEW" | "RETRY" | "VOID" | "ESCALATE";
type ConflictRow = {
  sale_id: string; organization_id: string; branch_id: string; terminal_id: string; cashier_id: string;
  shift_id: string; sale_created_at: Date; payload_text: string; payload_hash: string; error_code: string;
  last_error: string; retry_attempts: number; status: ConflictStatus; resolved_by: string | null;
  resolution_reason: string | null; resolved_at: Date | null;
};
const hashPayload = (payload: string) => createHash("sha256").update(payload, "utf8").digest("hex");
const quantity = (value: string) => {
  if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,3})?$/.test(value)) throw new ConflictException("Offline conflict quantity is invalid");
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole!) * 1000n + BigInt(fraction.padEnd(3, "0"));
};

@Injectable()
export class OfflineConflictService {
  constructor(@Inject(IdentityStore) private readonly db: IdentityStore, @Inject(Audit) private readonly audit: Audit) {}

  private branch(p: IdentityContext, branchId: string, permission: string) {
    if (!canAccessBranch(p, permission, branchId)) throw new ForbiddenException();
  }

  /** Locks the conflict row in the sale transaction so VOID and RETRY cannot race posting. */
  async authorizeSalePosting(tx: Sql, p: IdentityContext, input: {
    saleId: string; idempotencyKey: string; terminalId: string; shiftId: string;
    snapshotVersion: string; snapshotHash: string; lines: Array<{productId:string;quantity:string}>; cashAmount: string;
  }) {
    const [row] = await tx.query<ConflictRow>("SELECT * FROM branch_sync.offline_conflicts WHERE sale_id=$1 FOR UPDATE", [input.saleId]);
    // Ordinary online and first-attempt offline sales have no conflict record.
    if (!row) return;
    if (row.organization_id !== p.organizationId) throw new ConflictException("Offline sale identifier is already reserved");
    if (row.status !== "RETRY_REQUESTED") throw new ConflictException("Offline conflict requires an explicit supervisor-authorized retry");
    if (row.terminal_id !== input.terminalId || row.shift_id !== input.shiftId || row.cashier_id !== p.userId || p.terminalId !== row.terminal_id || p.branchId !== row.branch_id)
      throw new ForbiddenException("Offline retry identity does not match the original conflict");
    if (hashPayload(row.payload_text) !== row.payload_hash) throw new ConflictException("Offline payload integrity mismatch");
    let original: Record<string, unknown>;
    try { original = JSON.parse(row.payload_text) as Record<string, unknown>; } catch { throw new ConflictException("Stored offline payload is malformed"); }
    const originalLines = original.lines;
    const sameLines = Array.isArray(originalLines) && originalLines.length === input.lines.length && originalLines.every((line, index) => {
      if (!line || typeof line !== "object") return false;
      const item = line as {productId?:unknown;quantity?:unknown}, requested = input.lines[index]!;
      return item.productId === requested.productId && item.quantity === requested.quantity;
    });
    if (original.saleId !== input.saleId || original.idempotencyKey !== input.idempotencyKey || original.terminalId !== input.terminalId || original.shiftId !== input.shiftId || original.snapshotVersion !== input.snapshotVersion || original.snapshotHash !== input.snapshotHash || original.cashAmount !== input.cashAmount || !sameLines)
      throw new ConflictException("Offline retry payload differs from the immutable supervisor-reviewed sale");
  }

  private async event(tx: Sql, p: IdentityContext, row: Pick<ConflictRow, "sale_id" | "branch_id" | "payload_hash">, action: string, reason: string, requestId: string) {
    const [existing] = await tx.query<{ id: string }>("SELECT id FROM branch_sync.offline_conflict_events WHERE conflict_sale_id=$1 AND request_id=$2", [row.sale_id, requestId]);
    if (existing) return;
    await tx.query("INSERT INTO branch_sync.offline_conflict_events(id,conflict_sale_id,organization_id,branch_id,actor_id,action,reason,payload_hash,request_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [randomUUID(), row.sale_id, p.organizationId, row.branch_id, p.userId, action, reason.slice(0, 500), row.payload_hash, requestId]);
    await this.audit.append(tx, { ...contextOf(p, requestId), branchId: row.branch_id }, `offline.conflict.${action.toLowerCase()}`, "offline_conflict", row.sale_id, { reason, payloadHash: row.payload_hash, operation: action });
  }

  async report(p: IdentityContext, input: { saleId: string; branchId: string; terminalId: string; cashierId: string; shiftId: string; createdAt: string; payload: string; payloadHash: string; errorCode: string; error: string; attempts: number }, requestId: string) {
    this.branch(p, input.branchId, "pos.sales.create");
    if (p.branchId !== input.branchId || p.terminalId !== input.terminalId || p.userId !== input.cashierId) throw new ForbiddenException("Conflict report must come from its bound cashier terminal");
    if (input.payload.length > 262144 || hashPayload(input.payload) !== input.payloadHash) throw new ConflictException("Offline payload integrity mismatch");
    const createdAt = Date.parse(input.createdAt);
    if (!Number.isFinite(createdAt) || createdAt > Date.now() + 30_000) throw new ConflictException("Offline sale timestamp is invalid");
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(input.payload) as Record<string, unknown>; } catch { throw new ConflictException("Offline conflict payload is malformed"); }
    if (payload.saleId !== input.saleId || payload.idempotencyKey !== input.saleId || payload.terminalId !== input.terminalId || payload.shiftId !== input.shiftId || !Array.isArray(payload.lines) || !payload.lines.length) throw new ConflictException("Offline conflict payload scope is invalid");
    return this.db.transaction(`offline-conflict:${p.organizationId}:${input.saleId}`, async tx => {
      const [terminal] = await tx.query("SELECT t.id FROM public.\"Terminal\" t JOIN public.\"Branch\" b ON b.id=t.\"branchId\" WHERE t.id=$1 AND t.\"organizationId\"=$2 AND t.\"branchId\"=$3 AND t.active AND b.active FOR UPDATE OF t", [input.terminalId, p.organizationId, input.branchId]);
      if (!terminal) throw new ForbiddenException("Terminal is inactive or outside the authorized branch");
      const [posted] = await tx.query("SELECT id FROM retail.sales WHERE id=$1 AND organization_id=$2", [input.saleId, p.organizationId]);
      if (posted) throw new ConflictException("A posted sale cannot be registered as an unresolved conflict");
      await tx.query("INSERT INTO branch_sync.offline_conflicts(sale_id,organization_id,branch_id,terminal_id,cashier_id,shift_id,sale_created_at,payload_text,payload_hash,error_code,last_error,retry_attempts) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(sale_id) DO NOTHING", [input.saleId,p.organizationId,input.branchId,input.terminalId,input.cashierId,input.shiftId,new Date(createdAt),input.payload,input.payloadHash,input.errorCode,input.error.slice(0,500),input.attempts]);
      const [row] = await tx.query<ConflictRow>("SELECT * FROM branch_sync.offline_conflicts WHERE sale_id=$1 FOR UPDATE", [input.saleId]);
      if (!row || row.organization_id !== p.organizationId || row.branch_id !== input.branchId || row.payload_hash !== input.payloadHash || row.payload_text !== input.payload || row.cashier_id !== p.userId || row.terminal_id !== p.terminalId) throw new ConflictException("Offline conflict identity or immutable payload mismatch");
      const [prior] = await tx.query("SELECT id FROM branch_sync.offline_conflict_events WHERE conflict_sale_id=$1 AND action='REPORTED'", [row.sale_id]);
      if (!prior) await this.event(tx, p, row, "REPORTED", `${input.errorCode}: ${input.error}`, requestId);
      if (row.status === "RETRY_REQUESTED") {
        await tx.query("UPDATE branch_sync.offline_conflicts SET status='OPEN',resolved_by=NULL,resolution_reason=NULL,resolved_at=NULL,last_error=$2,retry_attempts=GREATEST(retry_attempts,$3),updated_at=now() WHERE sale_id=$1", [row.sale_id,input.error.slice(0,500),input.attempts]);
        await this.event(tx,p,row,"RETRY_FAILED",`${input.errorCode}: ${input.error}`,requestId);
      }
      await tx.query("UPDATE branch_sync.offline_conflicts SET retry_attempts=GREATEST(retry_attempts,$2),updated_at=now() WHERE sale_id=$1", [row.sale_id,input.attempts]);
      return { saleId: row.sale_id, status: row.status, payloadHash: row.payload_hash };
    });
  }

  async list(p: IdentityContext, branchId: string, status?: string) {
    const [branch] = await this.db.query<{id:string}>("SELECT id FROM public.\"Branch\" WHERE id=$1 AND \"organizationId\"=$2", [branchId,p.organizationId]);
    if (!branch) throw new NotFoundException("Branch not found");
    this.branch(p, branchId, "pos.sales.read");
    const allowed = ["OPEN","ESCALATED","RETRY_REQUESTED","VOIDED","RESOLVED"];
    if (status && !allowed.includes(status)) throw new ConflictException("Unknown conflict status");
    return this.db.query("SELECT c.sale_id,c.branch_id,c.terminal_id,t.code AS terminal_code,c.cashier_id,u.\"displayName\" AS cashier_name,c.shift_id,c.sale_created_at,c.error_code,c.last_error,c.retry_attempts,c.payload_hash,c.status,c.created_at,c.updated_at,c.resolved_by,c.resolution_reason,c.resolved_at FROM branch_sync.offline_conflicts c JOIN public.\"Terminal\" t ON t.id=c.terminal_id JOIN public.\"User\" u ON u.id=c.cashier_id WHERE c.organization_id=$1 AND c.branch_id=$2 AND ($3::text IS NULL OR c.status=$3) ORDER BY c.created_at DESC LIMIT 200", [p.organizationId,branchId,status ?? null]);
  }

  async details(p: IdentityContext, saleId: string) {
    const [row] = await this.db.query<ConflictRow & { terminal_code:string; cashier_name:string }>("SELECT c.*,t.code AS terminal_code,u.\"displayName\" AS cashier_name FROM branch_sync.offline_conflicts c JOIN public.\"Terminal\" t ON t.id=c.terminal_id JOIN public.\"User\" u ON u.id=c.cashier_id WHERE c.sale_id=$1 AND c.organization_id=$2", [saleId,p.organizationId]);
    if (!row) throw new NotFoundException();
    this.branch(p,row.branch_id,"pos.sales.read");
    let payload: unknown;
    try { payload = JSON.parse(row.payload_text); } catch { payload = null; }
    const events = await this.db.query("SELECT id,actor_id,action,reason,payload_hash,request_id,created_at FROM branch_sync.offline_conflict_events WHERE organization_id=$1 AND conflict_sale_id=$2 ORDER BY created_at,id", [p.organizationId,saleId]);
    const [availability] = await this.db.query("SELECT COALESCE(jsonb_agg(jsonb_build_object('productId',a.product_id,'available',a.quantity::text)),'[]'::jsonb) AS stock FROM inventory.availability a WHERE a.organization_id=$1 AND a.branch_id=$2", [p.organizationId,row.branch_id]);
    return { ...row, payload, payloadIntegrityValid: hashPayload(row.payload_text) === row.payload_hash, stock: availability?.stock ?? [], events };
  }

  async decide(p: IdentityContext, saleId: string, input: { action: ConflictAction; reason: string }, requestId: string) {
    if (!canAccessBranch(p,"pos.sales.read",p.branchId) || !canAccessBranch(p,"pos.voids.create",p.branchId)) throw new ForbiddenException();
    const reason = input.reason.trim();
    if (reason.length < 10 || reason.length > 500) throw new ConflictException("A 10-500 character decision reason is required");
    return this.db.transaction(`offline-conflict:${p.organizationId}:${saleId}`, async tx => {
      const [row] = await tx.query<ConflictRow>("SELECT * FROM branch_sync.offline_conflicts WHERE sale_id=$1 AND organization_id=$2 FOR UPDATE", [saleId,p.organizationId]);
      if (!row) throw new NotFoundException();
      this.branch(p,row.branch_id,"pos.sales.read"); this.branch(p,row.branch_id,"pos.voids.create");
      if (input.action !== "REVIEW" && row.cashier_id === p.userId) throw new ForbiddenException("The cashier who created the sale cannot resolve its conflict");
      if (row.status === "RETRY_REQUESTED" && input.action === "RETRY" && row.resolved_by === p.userId && row.resolution_reason === reason) return { saleId, status: row.status, idempotent: true };
      if (row.status === "VOIDED" && input.action === "VOID" && row.resolved_by === p.userId && row.resolution_reason === reason) return { saleId, status: row.status, idempotent: true };
      if (!["OPEN","ESCALATED"].includes(row.status)) throw new ConflictException("Offline conflict has already been decided");
      if (hashPayload(row.payload_text) !== row.payload_hash) throw new ConflictException("Offline payload integrity mismatch; resolution denied");
      const payload = JSON.parse(row.payload_text) as { lines?: Array<{productId?:string;quantity?:string}> };
      let status: ConflictStatus = row.status, eventAction: string;
      if (input.action === "REVIEW") eventAction = "REVIEWED";
      else if (input.action === "ESCALATE") { status = "ESCALATED"; eventAction = "ESCALATED"; }
      else if (input.action === "RETRY") {
        const [terminal] = await tx.query("SELECT id FROM public.\"Terminal\" WHERE id=$1 AND \"organizationId\"=$2 AND \"branchId\"=$3 AND active FOR UPDATE", [row.terminal_id,row.organization_id,row.branch_id]);
        if (!terminal) throw new ConflictException("Revoked or inactive terminals cannot retry offline sales");
        for (const line of payload.lines ?? []) {
          if (!line.productId || !line.quantity) throw new ConflictException("Offline sale line is incomplete");
          const [stock] = await tx.query<{quantity:string}>("SELECT quantity::text FROM inventory.availability WHERE organization_id=$1 AND branch_id=$2 AND product_id=$3", [row.organization_id,row.branch_id,line.productId]);
          if (!stock || quantity(stock.quantity) < quantity(line.quantity)) throw new ConflictException("Verified replenishment is insufficient for this sale");
        }
        status = "RETRY_REQUESTED"; eventAction = "RETRY_REQUESTED";
      } else {
        const [posted] = await tx.query("SELECT id FROM retail.sales WHERE id=$1 AND organization_id=$2", [row.sale_id,row.organization_id]);
        if (posted) throw new ConflictException("A committed sale cannot be voided as an offline conflict");
        status = "VOIDED"; eventAction = "VOIDED";
      }
      if (status !== row.status) await tx.query("UPDATE branch_sync.offline_conflicts SET status=$2,resolved_by=$3,resolution_reason=$4,resolved_at=now(),updated_at=now() WHERE sale_id=$1", [saleId,status,p.userId,reason]);
      await this.event(tx,p,row,eventAction,reason,requestId);
      return { saleId,status,idempotent:false };
    });
  }

  async command(p: IdentityContext, saleId: string) {
    const [row] = await this.db.query<ConflictRow>("SELECT * FROM branch_sync.offline_conflicts WHERE sale_id=$1 AND organization_id=$2", [saleId,p.organizationId]);
    if (!row) throw new NotFoundException();
    if (p.branchId !== row.branch_id || p.terminalId !== row.terminal_id || p.userId !== row.cashier_id) throw new ForbiddenException();
    return { saleId,status:row.status,reason:row.resolution_reason };
  }

  async acknowledgeRetry(p: IdentityContext, saleId: string, requestId: string) {
    return this.db.transaction(`offline-conflict:${p.organizationId}:${saleId}`,async tx=>{
      const [row] = await tx.query<ConflictRow>("SELECT * FROM branch_sync.offline_conflicts WHERE sale_id=$1 AND organization_id=$2 FOR UPDATE", [saleId,p.organizationId]);
      if (!row) throw new NotFoundException();
      if (p.branchId !== row.branch_id || p.terminalId !== row.terminal_id || p.userId !== row.cashier_id) throw new ForbiddenException();
      if (row.status === "RESOLVED") return { saleId,status:row.status,idempotent:true };
      if (row.status !== "RETRY_REQUESTED") throw new ConflictException("No supervisor-authorized retry is pending");
      const [sale] = await tx.query("SELECT id FROM retail.sales WHERE id=$1 AND organization_id=$2", [saleId,p.organizationId]);
      if (!sale) throw new ConflictException("Retry acknowledgement requires a committed sale");
      await tx.query("UPDATE branch_sync.offline_conflicts SET status='RESOLVED',updated_at=now() WHERE sale_id=$1", [saleId]);
      await this.event(tx,p,row,"RETRY_SUCCEEDED","Authorized retry committed exactly once",requestId);
      return { saleId,status:"RESOLVED",idempotent:false };
    });
  }
}
