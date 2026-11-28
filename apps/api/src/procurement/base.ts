import {
  Inject,
  Injectable,
  NotFoundException,
  ForbiddenException,
} from "@nestjs/common";
import { effectiveGrants } from "../identity/types.js";
import type { IdentityContext } from "../identity/types.js";
import type { Sql } from "../identity/store.js";
import { InventoryAccess } from "../inventory/access.js";
import { InventoryLedger } from "../inventory/ledger.js";
import { ReceivingService } from "../inventory/receiving.js";
import { randomUUID } from "node:crypto";
import { canonical, digest } from "../identity/crypto.js";
export interface PurchaseDoc extends Record<string, unknown> {
  id: string;
  organization_id: string;
  branch_id: string;
  supplier_id: string;
  kind: string;
  state: string;
  reference: string;
  reason: string;
  parent_id: string | null;
  revision_of: string | null;
  created_by: string;
  total: string;
  terms_days: number;
  approval_steps: string[];
  tolerance_bps: number;
  due_on: string | null;
  expected_on: string | null;
}
export interface PurchaseLine extends Record<string, unknown> {
  id: string;
  product_id: string;
  quantity: string;
  unit_cost: string;
  tax_bps: number;
  total: string;
  order_line_id: string | null;
  position_id: string | null;
  agreement_id: string | null;
}
export const readPermissions = [
  "purchases.read",
  "purchases.manage",
  "warehouse.read",
  "finance.read",
];
@Injectable()
export class ProcurementBase {
  constructor(
    @Inject(InventoryAccess) readonly access: InventoryAccess,
    @Inject(InventoryLedger) readonly ledger: InventoryLedger,
    @Inject(ReceivingService) readonly receiving: ReceivingService,
  ) {}
  async global(tx: Sql, p: IdentityContext, permission: string) {
    const grants = await this.access.auth.grants(
      tx,
      p.userId,
      p.organizationId,
    );
    if (
      !p.globalPermissions.includes(permission) ||
      !effectiveGrants(grants, null).includes(permission)
    )
      throw new ForbiddenException(
        "Current organization-wide authority required",
      );
  }
  async doc(
    p: IdentityContext,
    id: string,
    tx: Sql = this.access.auth.store,
    lock = false,
  ) {
    const [doc] = await tx.query<PurchaseDoc>(
      "SELECT *,total::text,due_on::text,expected_on::text FROM procurement.documents WHERE id=$1 AND organization_id=$2" +
        (lock ? " FOR UPDATE" : ""),
      [id, p.organizationId],
    );
    if (!doc) throw new NotFoundException();
    await this.access.branch(tx, p, doc.branch_id, readPermissions);
    if (
      ["invoice", "credit", "payment"].includes(doc.kind) &&
      !["finance.read", "finance.post"].some(
        (code) =>
          p.globalPermissions.includes(code) ||
          (p.branchId === doc.branch_id && p.permissions.includes(code)),
      )
    )
      throw new ForbiddenException();
    return doc;
  }
  lines(tx: Sql, id: string) {
    return tx.query<PurchaseLine>(
      "SELECT *,quantity::text,unit_cost::text,total::text FROM procurement.lines WHERE document_id=$1 ORDER BY id",
      [id],
    );
  }
  async event(
    tx: Sql,
    p: IdentityContext,
    doc: PurchaseDoc,
    action: string,
    note: string,
    requestId: string,
    details: unknown = {},
  ) {
    await tx.query(
      "INSERT INTO procurement.events(organization_id,document_id,actor_id,action,note,details) VALUES($1,$2,$3,$4,$5,$6)",
      [p.organizationId, doc.id, p.userId, action, note, details],
    );
    await this.access.audit(
      tx,
      p,
      doc.branch_id,
      "procurement." + action,
      doc.id,
      requestId,
      null,
      {
        payloadHash: digest(
          canonical({
            documentId: doc.id,
            kind: doc.kind,
            reference: doc.reference,
            total: doc.total,
            supplier: doc.supplier_snapshot,
            lines: await this.lines(tx, doc.id),
            action,
            note,
            details,
          }),
        ),
      },
    );
  }
  async state(tx: Sql, id: string, state: string) {
    await tx.query(
      "UPDATE procurement.documents SET state=$2,updated_at=now() WHERE id=$1",
      [id, state],
    );
  }
  async pendingPermission(tx: Sql, doc: PurchaseDoc) {
    const [count] = await tx.query<{ count: string }>(
      "SELECT count(*)::text FROM procurement.decisions WHERE document_id=$1 AND approved=true",
      [doc.id],
    );
    return {
      step: Number(count?.count ?? 0),
      permission: doc.approval_steps[Number(count?.count ?? 0)],
    };
  }
  async lockSupplier(tx: Sql, org: string, id: string) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      "supplier:" + org + ":" + id,
    ]);
  }
  async payable(tx: Sql, p: IdentityContext, invoiceId: string, lock = true) {
    const [payable] = await tx.query<{
      id: string;
      amount: string;
      authorized_by: string;
      invoice_creator: string;
    }>(
      "SELECT p.id,p.amount::text,p.authorized_by,d.created_by AS invoice_creator FROM procurement.payables p JOIN procurement.documents d ON d.id=p.invoice_id WHERE p.invoice_id=$1 AND p.organization_id=$2" +
        (lock ? " FOR UPDATE OF p" : ""),
      [invoiceId, p.organizationId],
    );
    if (!payable) throw new NotFoundException("Posted payable required");
    return payable;
  }
  async outstanding(tx: Sql, payableId: string) {
    const [row] = await tx.query<{ amount: string }>(
      "SELECT COALESCE(sum(amount),0)::text AS amount FROM procurement.ap_entries WHERE payable_id=$1",
      [payableId],
    );
    return row?.amount ?? "0";
  }
  uuid() {
    return randomUUID();
  }
}
