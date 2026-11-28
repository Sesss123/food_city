import { InventoryFault } from "./errors.js";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type {
  z,
  countCreateSchema,
  countCaptureSchema,
  adjustmentCreateSchema,
  inventoryFoundSchema,
  inventoryMoveSchema,
  inventorySweepSchema,
} from "@retail/validation";
import type { IdentityContext } from "../identity/types.js";
import type { Sql } from "../identity/store.js";
import { Approvals, approvalDigest } from "../identity/approvals.js";
import { InventoryAccess } from "./access.js";
import { InventoryLedger, type Leg } from "./ledger.js";
import { fixed, decimal, signedQuantity, rounded } from "./math.js";
interface Position extends Record<string, unknown> {
  id: string;
  branchId: string;
  productId: string;
  lotId: string;
  binId: string;
  quantity: string;
  revision: string;
  kind: string;
  unitCost: string | null;
  unit: "each" | "kg";
  eligible: boolean;
}
export interface Detail {
  positionId: string | null;
  productId: string;
  lotId: string;
  binId: string;
  quantity: string;
  expectedQuantity: string;
  expectedRevision: string;
  unitCost: string | null;
  destinationBinId?: string;
  allocationId?: string;
}
interface ControlDoc extends Record<string, unknown> {
  id: string;
  branch_id: string;
  created_by: string;
  state: string;
  reason: string;
  kind: string;
  details: Detail[];
  transfer_id: string | null;
}
@Injectable()
export class InventoryControls {
  constructor(
    @Inject(InventoryAccess) readonly access: InventoryAccess,
    @Inject(InventoryLedger) readonly ledger: InventoryLedger,
    @Inject(Approvals) readonly approvals: Approvals,
  ) {}
  async position(tx: Sql, p: IdentityContext, id: string, branch: string) {
    const [row] = await tx.query<Position>(
      `SELECT d.id,d.branch_id AS "branchId",d.product_id AS "productId",d.lot_id AS "lotId",d.bin_id AS "binId",d.quantity::text,d.revision::text,d.kind,d.unit_cost::text AS "unitCost",d.unit,(d.expires_on IS NULL OR d.expires_on>=(now() AT TIME ZONE b.timezone)::date) AND (NOT COALESCE(pp.expiry_required,false) OR d.expires_on IS NOT NULL) AS eligible FROM inventory.stock_detail d JOIN public."Branch" b ON b.id=d.branch_id LEFT JOIN inventory.product_policies pp ON pp.product_id=d.product_id WHERE d.id=$1 AND d.organization_id=$2 AND d.branch_id=$3`,
      [id, p.organizationId, branch],
    );
    if (!row) throw new NotFoundException();
    return row;
  }
  async doc(
    p: IdentityContext,
    id: string,
    type: "count" | "adjustment",
    tx: Sql = this.access.auth.store,
    lock = false,
  ) {
    const table =
      type === "count" ? "inventory.counts" : "inventory.adjustments";
    const [doc] = await tx.query<ControlDoc>(
      `SELECT * FROM ${table} WHERE id=$1 AND organization_id=$2${lock ? " FOR UPDATE" : ""}`,
      [id, p.organizationId],
    );
    if (!doc) throw new NotFoundException();
    await this.access.branch(tx, p, doc.branch_id, [
      "warehouse.read",
      "inventory.read",
      "reports.read",
    ]);
    return doc;
  }
  async get(p: IdentityContext, id: string, type: "count" | "adjustment") {
    const doc = await this.doc(p, id, type);
    const lines =
      type === "count"
        ? await this.access.auth.store.query(
            'SELECT c.id,c.position_id AS "positionId",d.product_id AS "productId",d.sku,d.name,d.unit,d.lot_code AS "lotCode",d.bin_code AS "binCode",c.expected_quantity::text AS expected,c.expected_revision::text AS revision,c.counted_quantity::text AS counted,(d.revision<>c.expected_revision) AS stale FROM inventory.count_lines c JOIN inventory.stock_detail d ON d.id=c.position_id WHERE c.count_id=$1 ORDER BY c.id',
            [id],
          )
        : doc.details;
    return {
      id,
      state: doc.state,
      branchId: doc.branch_id,
      reason: doc.reason,
      createdBy: doc.created_by,
      kind: doc.kind,
      lines,
    };
  }
  createCount(
    p: IdentityContext,
    input: z.infer<typeof countCreateSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "count.create",
      [input.branchId],
      "warehouse.transfers.create",
      input,
      async (tx) => {
        const [bin] = await tx.query<{ kind: string }>(
          "SELECT kind FROM inventory.bins WHERE id=$1 AND organization_id=$2 AND branch_id=$3",
          [input.binId, p.organizationId, input.branchId],
        );
        if (!bin || ["reserved", "transit"].includes(bin.kind))
          throw new BadRequestException(
            "Count a storage bin; reconcile transit/reservations through their transfer documents",
          );
        const positions = await tx.query<{
          id: string;
          quantity: string;
          revision: string;
        }>(
          "SELECT id,quantity::text,revision::text FROM inventory.positions WHERE organization_id=$1 AND bin_id=$2 AND ($3::uuid[] IS NULL OR product_id=ANY($3::uuid[])) ORDER BY id LIMIT 1001",
          [
            p.organizationId,
            input.binId,
            input.productIds.length ? input.productIds : null,
          ],
        );
        if (!positions.length || positions.length > 1000)
          throw new BadRequestException(
            "Choose 1–1000 lot positions; split large stocktakes by bin/product scope",
          );
        const id = randomUUID();
        await tx.query(
          "INSERT INTO inventory.counts(id,organization_id,branch_id,bin_id,kind,created_by,reason) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            id,
            p.organizationId,
            input.branchId,
            input.binId,
            input.kind,
            p.userId,
            input.reason,
          ],
        );
        for (const position of positions)
          await tx.query(
            "INSERT INTO inventory.count_lines(organization_id,count_id,position_id,expected_quantity,expected_revision) VALUES($1,$2,$3,$4,$5)",
            [
              p.organizationId,
              id,
              position.id,
              position.quantity,
              position.revision,
            ],
          );
        await this.access.audit(
          tx,
          p,
          input.branchId,
          "inventory.count.started",
          id,
          requestId,
        );
        return { id, state: "draft" };
      },
    );
  }
  async capture(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof countCaptureSchema>,
    requestId: string,
  ) {
    const doc = await this.doc(p, id, "count");
    return this.access.command(
      p,
      input.sourceEvent,
      "count.capture",
      [doc.branch_id],
      "warehouse.transfers.create",
      { id, ...input },
      async (tx) => {
        const current = await this.doc(p, id, "count", tx, true);
        if (current.created_by !== p.userId || current.state !== "draft")
          throw new ForbiddenException(
            "Only the creator may capture an open count",
          );
        if (
          new Set(input.items.map((i) => i.lineId)).size !== input.items.length
        )
          throw new BadRequestException();
        for (const item of input.items) {
          const [line] = await tx.query<{ unit: string }>(
            "SELECT p.unit FROM inventory.count_lines c JOIN inventory.positions q ON q.id=c.position_id JOIN retail.products p ON p.id=q.product_id WHERE c.id=$1 AND c.count_id=$2",
            [item.lineId, id],
          );
          if (
            !line ||
            (line.unit === "each" && fixed(item.quantity, 3) % 1000n !== 0n)
          )
            throw new BadRequestException("Invalid counted base quantity");
          await tx.query(
            "UPDATE inventory.count_lines SET counted_quantity=$2 WHERE id=$1",
            [item.lineId, item.quantity],
          );
        }
        await this.access.audit(
          tx,
          p,
          doc.branch_id,
          "inventory.count.captured",
          id,
          requestId,
        );
        return { id, state: "draft" };
      },
    );
  }
  async submitCount(
    p: IdentityContext,
    id: string,
    event: string,
    requestId: string,
    cancel = false,
  ) {
    const doc = await this.doc(p, id, "count");
    return this.access.command(
      p,
      event,
      cancel ? "count.cancel" : "count.submit",
      [doc.branch_id],
      "warehouse.transfers.create",
      { id },
      async (tx) => {
        const current = await this.doc(p, id, "count", tx, true);
        if (
          current.created_by !== p.userId ||
          !["draft", "submitted"].includes(current.state)
        )
          throw new ForbiddenException();
        if (!cancel) {
          if (current.state !== "draft") throw new ConflictException();
          const missing = await tx.query(
            "SELECT id FROM inventory.count_lines WHERE count_id=$1 AND counted_quantity IS NULL LIMIT 1",
            [id],
          );
          if (missing.length)
            throw new BadRequestException(
              "All scoped positions require an explicit counted quantity",
            );
        }
        const state = cancel ? "canceled" : "submitted";
        await tx.query("UPDATE inventory.counts SET state=$2 WHERE id=$1", [
          id,
          state,
        ]);
        await this.access.audit(
          tx,
          p,
          doc.branch_id,
          "inventory.count." + state,
          id,
          requestId,
        );
        return { id, state };
      },
    );
  }
  createAdjustment(
    p: IdentityContext,
    input: z.infer<typeof adjustmentCreateSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "adjustment.create",
      [input.branchId],
      "inventory.adjust",
      input,
      async (tx) => {
        if (
          new Set(input.items.map((i) => i.positionId)).size !==
          input.items.length
        )
          throw new BadRequestException("Duplicate position");
        const details: Detail[] = [];
        for (const item of input.items) {
          const position = await this.position(
              tx,
              p,
              item.positionId,
              input.branchId,
            ),
            quantity = signedQuantity(item.quantity);
          if (
            !quantity ||
            (position.unit === "each" && quantity % 1000n !== 0n) ||
            ["reserved", "transit"].includes(position.kind)
          )
            throw new BadRequestException(
              "Invalid quantity or protected transfer location",
            );
          if (input.kind === "writeoff" && quantity >= 0n)
            throw new BadRequestException(
              "Write-offs require a negative quantity",
            );
          if (input.kind === "release") {
            if (
              quantity <= 0n ||
              !["quarantine", "damaged"].includes(position.kind) ||
              !item.destinationBinId ||
              !position.eligible
            )
              throw new BadRequestException(
                "Only inspected, eligible held stock can be released",
              );
            const [bin] = await tx.query(
              "SELECT id FROM inventory.bins WHERE id=$1 AND organization_id=$2 AND branch_id=$3 AND kind='sellable'",
              [item.destinationBinId, p.organizationId, input.branchId],
            );
            if (!bin) throw new BadRequestException();
          }
          if (
            (input.kind === "release" ? -quantity : quantity) +
              fixed(position.quantity, 3) <
            0n
          )
            throw new ConflictException(
              "Adjustment exceeds current lot quantity",
            );
          details.push({
            positionId: position.id,
            productId: position.productId,
            lotId: position.lotId,
            binId: position.binId,
            quantity: item.quantity,
            expectedQuantity: position.quantity,
            expectedRevision: position.revision,
            unitCost: position.unitCost,
            ...(item.destinationBinId
              ? { destinationBinId: item.destinationBinId }
              : {}),
          });
        }
        const id = randomUUID();
        await tx.query(
          "INSERT INTO inventory.adjustments(id,organization_id,branch_id,kind,created_by,details,reason) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            id,
            p.organizationId,
            input.branchId,
            input.kind,
            p.userId,
            JSON.stringify(details),
            input.reason,
          ],
        );
        await this.access.audit(
          tx,
          p,
          input.branchId,
          "inventory.adjustment.requested",
          id,
          requestId,
        );
        return { id, state: "submitted" };
      },
    );
  }
  found(
    p: IdentityContext,
    input: z.infer<typeof inventoryFoundSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "adjustment.found",
      [input.branchId],
      "inventory.adjust",
      input,
      async (tx) => {
        const [product] = await tx.query<{ unit: string }>(
          "SELECT unit FROM retail.products WHERE id=$1 AND organization_id=$2",
          [input.productId, p.organizationId],
        );
        if (
          !product ||
          fixed(input.quantity, 3) <= 0n ||
          (product.unit === "each" && fixed(input.quantity, 3) % 1000n !== 0n)
        )
          throw new BadRequestException();
        const lot = randomUUID(),
          id = randomUUID(),
          bin = await this.ledger.bin(
            tx,
            p.organizationId,
            input.branchId,
            "QUARANTINE",
          );
        await tx.query(
          "INSERT INTO inventory.lots(id,organization_id,product_id,code,expires_on,unit_cost,provenance,source_event) VALUES($1,$2,$3,$4,$5,$6,'found',$7)",
          [
            lot,
            p.organizationId,
            input.productId,
            input.lotCode,
            input.expiresOn,
            input.unitCost,
            input.sourceEvent,
          ],
        );
        const details: Detail[] = [
          {
            positionId: null,
            productId: input.productId,
            lotId: lot,
            binId: bin,
            quantity: input.quantity,
            expectedQuantity: "0",
            expectedRevision: "0",
            unitCost: input.unitCost,
          },
        ];
        await tx.query(
          "INSERT INTO inventory.adjustments(id,organization_id,branch_id,kind,created_by,details,reason) VALUES($1,$2,$3,'found',$4,$5,$6)",
          [
            id,
            p.organizationId,
            input.branchId,
            p.userId,
            JSON.stringify(details),
            input.reason,
          ],
        );
        await this.access.audit(
          tx,
          p,
          input.branchId,
          "inventory.found_stock.requested",
          id,
          requestId,
        );
        return { id, state: "submitted" };
      },
    );
  }
  async transferLoss(
    p: IdentityContext,
    transferId: string,
    event: string,
    reason: string,
    requestId: string,
  ) {
    const [transfer] = await this.access.auth.store.query<{
      source_branch: string;
    }>(
      "SELECT source_branch FROM inventory.transfers WHERE id=$1 AND organization_id=$2",
      [transferId, p.organizationId],
    );
    if (!transfer) throw new NotFoundException();
    return this.access.command(
      p,
      event,
      "transfer.loss.request",
      [transfer.source_branch],
      "inventory.adjust",
      { transferId, reason },
      async (tx) => {
        const [doc] = await tx.query<{ state: string }>(
          "SELECT state FROM inventory.transfers WHERE id=$1 FOR UPDATE",
          [transferId],
        );
        if (doc?.state !== "discrepancy")
          throw new ConflictException(
            "Only an unresolved transfer discrepancy can be written off",
          );
        const rows = await tx.query<{
          id: string;
          product_id: string;
          lot_id: string;
          remaining: string;
        }>(
          "SELECT id,product_id,lot_id,(quantity-received_good-received_hold-lost_quantity)::text AS remaining FROM inventory.transfer_allocations WHERE transfer_id=$1 AND quantity>received_good+received_hold+lost_quantity ORDER BY product_id,id",
          [transferId],
        );
        if (!rows.length) throw new ConflictException();
        const transit = await this.ledger.bin(
            tx,
            p.organizationId,
            transfer.source_branch,
            "IN_TRANSIT",
          ),
          details: Detail[] = [];
        for (const row of rows) {
          const [position] = await tx.query<{
            id: string;
            quantity: string;
            revision: string;
            unit_cost: string | null;
          }>(
            "SELECT p.id,p.quantity::text,p.revision::text,l.unit_cost::text FROM inventory.positions p JOIN inventory.lots l ON l.id=p.lot_id WHERE p.bin_id=$1 AND p.lot_id=$2",
            [transit, row.lot_id],
          );
          if (!position) throw new ConflictException();
          details.push({
            positionId: position.id,
            productId: row.product_id,
            lotId: row.lot_id,
            binId: transit,
            quantity: "-" + row.remaining,
            expectedQuantity: position.quantity,
            expectedRevision: position.revision,
            unitCost: position.unit_cost,
            allocationId: row.id,
          });
        }
        const id = randomUUID();
        await tx.query(
          "INSERT INTO inventory.adjustments(id,organization_id,branch_id,kind,created_by,details,reason,transfer_id) VALUES($1,$2,$3,'transfer_loss',$4,$5,$6,$7)",
          [
            id,
            p.organizationId,
            transfer.source_branch,
            p.userId,
            JSON.stringify(details),
            reason,
            transferId,
          ],
        );
        await this.access.audit(
          tx,
          p,
          transfer.source_branch,
          "inventory.transfer_loss.requested",
          id,
          requestId,
        );
        return { id, state: "submitted" };
      },
    );
  }
  async plan(
    tx: Sql,
    p: IdentityContext,
    doc: ControlDoc,
    type: "count" | "adjustment",
  ) {
    const details: Detail[] =
      type === "adjustment"
        ? doc.details
        : await tx.query<Detail>(
            'SELECT c.position_id AS "positionId",q.product_id AS "productId",q.lot_id AS "lotId",q.bin_id AS "binId",(c.counted_quantity-c.expected_quantity)::text AS quantity,c.expected_quantity::text AS "expectedQuantity",c.expected_revision::text AS "expectedRevision",l.unit_cost::text AS "unitCost" FROM inventory.count_lines c JOIN inventory.positions q ON q.id=c.position_id JOIN inventory.lots l ON l.id=q.lot_id WHERE c.count_id=$1 ORDER BY c.id',
            [doc.id],
          );
    await this.ledger.lock(
      tx,
      p.organizationId,
      details.map((i) => ({ branchId: doc.branch_id, productId: i.productId })),
    );
    let value = 0n,
      known = true;
    for (const detail of details) {
      if (detail.positionId) {
        const position = await this.position(
          tx,
          p,
          detail.positionId,
          doc.branch_id,
        );
        if (
          position.revision !== detail.expectedRevision ||
          fixed(position.quantity, 3) !== fixed(detail.expectedQuantity, 3)
        )
          throw new InventoryFault("INVENTORY_STALE_SNAPSHOT");
        if (doc.kind === "release" && !position.eligible)
          throw new ConflictException("Released lot is no longer eligible");
      }
      const delta = signedQuantity(detail.quantity),
        absolute = delta < 0n ? -delta : delta;
      if (detail.unitCost === null && absolute) known = false;
      else if (detail.unitCost !== null)
        value += rounded(absolute * fixed(detail.unitCost), 1000n);
    }
    return { details, amount: decimal(value), known };
  }
  async approval(
    p: IdentityContext,
    id: string,
    type: "count" | "adjustment",
    event: string,
    requestId: string,
  ) {
    const doc = await this.doc(p, id, type);
    const permission =
      type === "count" ? "warehouse.transfers.create" : "inventory.adjust";
    return this.access.command(
      p,
      event,
      type + ".approval",
      [doc.branch_id],
      permission,
      { id, type },
      async (tx) => {
        const current = await this.doc(p, id, type, tx, true);
        if (current.created_by !== p.userId || current.state !== "submitted")
          throw new ForbiddenException();
        const plan = await this.plan(tx, p, current, type),
          payload = {
            documentId: id,
            type,
            kind: current.kind,
            reason: current.reason,
            items: plan.details,
            valuationKnown: plan.known,
            knownValue: plan.amount,
          };
        const [policy] = await tx.query<{ ttl_seconds: number }>(
          "SELECT ttl_seconds FROM identity.approval_policies WHERE organization_id=$1 AND action='inventory.adjust'",
          [p.organizationId],
        );
        if (!policy) throw new ForbiddenException();
        const approvalId = randomUUID();
        await tx.query(
          "INSERT INTO identity.approvals(id,organization_id,branch_id,requester_id,requester_session_id,action,target_id,payload_hash,payload,amount,expires_at) VALUES($1,$2,$3,$4,$5,'inventory.adjust',$6,$7,$8,$9,now()+$10*interval '1 second')",
          [
            approvalId,
            p.organizationId,
            doc.branch_id,
            p.userId,
            p.sessionId,
            id,
            approvalDigest(
              "inventory.adjust",
              id,
              doc.branch_id,
              plan.amount,
              payload,
            ),
            payload,
            plan.amount,
            policy.ttl_seconds,
          ],
        );
        await this.access.audit(
          tx,
          p,
          doc.branch_id,
          "security.approval.requested",
          id,
          requestId,
          approvalId,
        );
        return { id: approvalId, state: "pending", documentId: id };
      },
    );
  }
  async post(
    p: IdentityContext,
    id: string,
    type: "count" | "adjustment",
    event: string,
    approvalId: string,
    requestId: string,
  ) {
    const doc = await this.doc(p, id, type);
    const permission =
      type === "count" ? "warehouse.transfers.create" : "inventory.adjust";
    return this.access.command(
      p,
      event,
      type + ".post",
      [doc.branch_id],
      permission,
      { id, type, approvalId },
      async (tx) => {
        const current = await this.doc(p, id, type, tx, true);
        if (current.created_by !== p.userId || current.state !== "submitted")
          throw new ForbiddenException();
        if (current.transfer_id) {
          const [transfer] = await tx.query<{ state: string }>(
            "SELECT state FROM inventory.transfers WHERE id=$1 FOR UPDATE",
            [current.transfer_id],
          );
          if (transfer?.state !== "discrepancy")
            throw new ConflictException("Transfer discrepancy changed");
        }
        const plan = await this.plan(tx, p, current, type),
          payload = {
            documentId: id,
            type,
            kind: current.kind,
            reason: current.reason,
            items: plan.details,
            valuationKnown: plan.known,
            knownValue: plan.amount,
          };
        const consumed = await this.approvals.consume(
          tx,
          p,
          "inventory.adjust",
          id,
          doc.branch_id,
          payload,
          approvalId,
          plan.amount,
          true,
        );
        const legs: Leg[] = [];
        for (const [index, item] of plan.details.entries()) {
          if (!signedQuantity(item.quantity)) continue;
          if (current.kind === "release") {
            legs.push(
              {
                branchId: doc.branch_id,
                productId: item.productId,
                lotId: item.lotId,
                binId: item.binId,
                quantity: "-" + item.quantity,
                key: index + ":held",
              },
              {
                branchId: doc.branch_id,
                productId: item.productId,
                lotId: item.lotId,
                binId: item.destinationBinId ?? "",
                quantity: item.quantity,
                key: index + ":released",
              },
            );
          } else
            legs.push({
              branchId: doc.branch_id,
              productId: item.productId,
              lotId: item.lotId,
              binId: item.binId,
              quantity: item.quantity,
              key: String(index),
            });
        }
        await this.ledger.post(
          tx,
          p,
          {
            kind:
              type === "count"
                ? "stocktake"
                : current.kind === "release"
                  ? "release"
                  : current.kind === "transfer_loss"
                    ? "transfer_loss"
                    : "adjustment",
            event,
            reference: id,
            reason: current.reason,
            requestId,
            approvalId: consumed,
          },
          legs,
        );
        if (current.transfer_id) {
          for (const item of plan.details) {
            if (!item.allocationId) throw new ConflictException();
            const changed = await tx.query(
              "UPDATE inventory.transfer_allocations SET lost_quantity=lost_quantity+$2 WHERE id=$1 AND quantity-received_good-received_hold-lost_quantity=$2 RETURNING id",
              [item.allocationId, decimal(-signedQuantity(item.quantity), 3)],
            );
            if (!changed.length)
              throw new ConflictException(
                "Outstanding transit quantity changed",
              );
          }
          const remaining = await tx.query(
            "SELECT id FROM inventory.transfer_allocations WHERE transfer_id=$1 AND quantity>received_good+received_hold+lost_quantity LIMIT 1",
            [current.transfer_id],
          );
          if (remaining.length)
            throw new ConflictException("Discrepancy is not fully resolved");
          await tx.query(
            "UPDATE inventory.transfers SET state='completed_with_loss',updated_at=now() WHERE id=$1",
            [current.transfer_id],
          );
        }
        await tx.query(
          `UPDATE ${type === "count" ? "inventory.counts" : "inventory.adjustments"} SET state='posted',posted_at=now() WHERE id=$1`,
          [id],
        );
        await this.access.audit(
          tx,
          p,
          doc.branch_id,
          "inventory." + type + ".posted",
          id,
          requestId,
          consumed,
        );
        return { id, state: "posted" };
      },
    );
  }
  move(
    p: IdentityContext,
    input: z.infer<typeof inventoryMoveSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "inventory.move",
      [input.branchId],
      "warehouse.transfers.create",
      input,
      async (tx) => {
        const position = await this.position(
          tx,
          p,
          input.positionId,
          input.branchId,
        );
        if (
          ["reserved", "transit"].includes(position.kind) ||
          fixed(input.quantity, 3) <= 0n ||
          fixed(input.quantity, 3) > fixed(position.quantity, 3) ||
          (position.unit === "each" && fixed(input.quantity, 3) % 1000n !== 0n)
        )
          throw new BadRequestException();
        const destination = await this.ledger.bin(
          tx,
          p.organizationId,
          input.branchId,
          input.kind === "damage" ? "DAMAGED" : "QUARANTINE",
        );
        if (destination === position.binId) throw new BadRequestException();
        await this.ledger.post(
          tx,
          p,
          {
            kind: "damage",
            event: input.sourceEvent,
            reference: position.id,
            reason: input.reason,
            requestId,
          },
          [
            {
              branchId: input.branchId,
              productId: position.productId,
              binId: position.binId,
              lotId: position.lotId,
              quantity: "-" + input.quantity,
              key: "out",
            },
            {
              branchId: input.branchId,
              productId: position.productId,
              binId: destination,
              lotId: position.lotId,
              quantity: input.quantity,
              key: "held",
            },
          ],
        );
        await this.access.audit(
          tx,
          p,
          input.branchId,
          "inventory.stock.held",
          position.id,
          requestId,
        );
        return { id: position.id, moved: input.quantity };
      },
    );
  }
  quarantineExpired(
    p: IdentityContext,
    input: z.infer<typeof inventorySweepSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "inventory.expiry",
      [input.branchId],
      "warehouse.transfers.create",
      input,
      async (tx) => {
        const rows = await tx.query<{
          id: string;
          product_id: string;
          bin_id: string;
          lot_id: string;
          quantity: string;
        }>(
          "SELECT id,product_id,bin_id,lot_id,quantity::text FROM inventory.stock_detail WHERE organization_id=$1 AND branch_id=$2 AND kind='sellable' AND expired=true AND quantity>0 AND ($3::uuid IS NULL OR product_id=$3) ORDER BY product_id,id LIMIT 500",
          [p.organizationId, input.branchId, input.productId ?? null],
        );
        await this.ledger.lock(
          tx,
          p.organizationId,
          rows.map((r) => ({
            branchId: input.branchId,
            productId: r.product_id,
          })),
        );
        const target = await this.ledger.bin(
          tx,
          p.organizationId,
          input.branchId,
          "QUARANTINE",
        );
        const legs = rows.flatMap((row) => [
          {
            branchId: input.branchId,
            productId: row.product_id,
            binId: row.bin_id,
            lotId: row.lot_id,
            quantity: "-" + row.quantity,
            key: row.id + ":out",
          },
          {
            branchId: input.branchId,
            productId: row.product_id,
            binId: target,
            lotId: row.lot_id,
            quantity: row.quantity,
            key: row.id + ":quarantine",
          },
        ]);
        await this.ledger.post(
          tx,
          p,
          {
            kind: "expiry",
            event: input.sourceEvent,
            reference: input.sourceEvent,
            reason: "Expired stock quarantine",
            requestId,
          },
          legs,
        );
        await this.access.audit(
          tx,
          p,
          input.branchId,
          "inventory.expiry.quarantined",
          input.sourceEvent,
          requestId,
        );
        return {
          id: input.sourceEvent,
          positions: rows.length,
          moreMayRemain: rows.length === 500,
        };
      },
    );
  }
}
