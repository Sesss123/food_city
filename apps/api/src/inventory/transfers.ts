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
  transferCreateSchema,
  transferPickSchema,
  transferReceiveSchema,
} from "@retail/validation";
import { canAccessBranch, type IdentityContext } from "../identity/types.js";
import type { Sql } from "../identity/store.js";
import { InventoryAccess } from "./access.js";
import { InventoryLedger, type Leg } from "./ledger.js";
import { ReceivingService } from "./receiving.js";
import { fixed, decimal, transferNext } from "./math.js";
export interface Transfer extends Record<string, unknown> {
  id: string;
  source_branch: string;
  destination_branch: string;
  requested_by: string;
  state: string;
  reason: string;
}
interface TransferLine extends Record<string, unknown> {
  id: string;
  product_id: string;
  quantity: string;
  unit: "each" | "kg";
}
export interface TransferAllocation extends Record<string, unknown> {
  id: string;
  product_id: string;
  lot_id: string;
  source_bin: string;
  quantity: string;
  received_good: string;
  received_hold: string;
  lost_quantity: string;
  unit: "each" | "kg";
  eligible: boolean;
}
@Injectable()
export class TransferService {
  constructor(
    @Inject(InventoryAccess) readonly access: InventoryAccess,
    @Inject(InventoryLedger) readonly ledger: InventoryLedger,
    @Inject(ReceivingService) readonly receiving: ReceivingService,
  ) {}
  async header(
    p: IdentityContext,
    id: string,
    tx: Sql = this.access.auth.store,
    lock = false,
  ) {
    const [doc] = await tx.query<Transfer>(
      "SELECT * FROM inventory.transfers WHERE id=$1 AND organization_id=$2" +
        (lock ? " FOR UPDATE" : ""),
      [id, p.organizationId],
    );
    if (!doc) throw new NotFoundException();
    return doc;
  }
  async get(p: IdentityContext, id: string) {
    const doc = await this.header(p, id);
    const permitted = ["warehouse.read", "inventory.read", "reports.read"].some(
      (code) =>
        (canAccessBranch(p, code, doc.source_branch) &&
          (!p.terminalId || p.branchId === doc.source_branch)) ||
        (canAccessBranch(p, code, doc.destination_branch) &&
          (!p.terminalId || p.branchId === doc.destination_branch)),
    );
    if (!permitted) throw new ForbiddenException();
    const lines = await this.access.auth.store.query(
      'SELECT l.id,l.product_id AS "productId",p.sku,p.name,p.unit,l.quantity::text,l.picked_quantity::text AS picked FROM inventory.transfer_lines l JOIN retail.products p ON p.id=l.product_id WHERE l.transfer_id=$1 ORDER BY l.id',
      [id],
    );
    const allocations = await this.access.auth.store.query(
      'SELECT a.id,a.product_id AS "productId",p.sku,p.name,p.unit,l.code AS "lotCode",l.expires_on::text AS "expiresOn",a.quantity::text,a.received_good::text AS good,a.received_hold::text AS held,a.lost_quantity::text AS lost FROM inventory.transfer_allocations a JOIN retail.products p ON p.id=a.product_id JOIN inventory.lots l ON l.id=a.lot_id WHERE a.transfer_id=$1 ORDER BY a.id',
      [id],
    );
    return {
      id,
      state: doc.state,
      sourceBranch: doc.source_branch,
      destinationBranch: doc.destination_branch,
      requestedBy: doc.requested_by,
      reason: doc.reason,
      lines,
      allocations,
    };
  }
  create(
    p: IdentityContext,
    input: z.infer<typeof transferCreateSchema>,
    requestId: string,
  ) {
    if (input.sourceBranch === input.destinationBranch)
      throw new BadRequestException();
    const authBranch = canAccessBranch(
      p,
      "warehouse.transfers.create",
      input.sourceBranch,
    )
      ? input.sourceBranch
      : input.destinationBranch;
    return this.access.command(
      p,
      input.sourceEvent,
      "transfer.create",
      [authBranch],
      "warehouse.transfers.create",
      input,
      async (tx) => {
        if (
          new Set(input.lines.map((l) => l.productId)).size !==
          input.lines.length
        )
          throw new BadRequestException("Duplicate transfer products");
        for (const branch of [input.sourceBranch, input.destinationBranch]) {
          const [valid] = await tx.query(
            'SELECT id FROM public."Branch" WHERE id=$1 AND "organizationId"=$2 AND active=true',
            [branch, p.organizationId],
          );
          if (!valid) throw new NotFoundException();
          await this.ledger.ensureBranch(tx, p.organizationId, branch);
        }
        const id = randomUUID();
        await tx.query(
          "INSERT INTO inventory.transfers(id,organization_id,source_branch,destination_branch,requested_by,reason) VALUES($1,$2,$3,$4,$5,$6)",
          [
            id,
            p.organizationId,
            input.sourceBranch,
            input.destinationBranch,
            p.userId,
            input.reason,
          ],
        );
        for (const line of input.lines) {
          const quantity = await this.receiving.quantity(
            tx,
            p,
            line.productId,
            line.quantity,
            line.unit,
          );
          await tx.query(
            "INSERT INTO inventory.transfer_lines(organization_id,transfer_id,product_id,quantity) VALUES($1,$2,$3,$4)",
            [p.organizationId, id, line.productId, quantity.base],
          );
        }
        if (input.replenishmentId) {
          if (input.lines.length !== 1)
            throw new BadRequestException(
              "A replenishment conversion uses one product",
            );
          const updated = await tx.query(
            "UPDATE inventory.replenishments SET state='converted',transfer_id=$2 WHERE id=$1 AND organization_id=$3 AND branch_id=$4 AND source_branch=$5 AND state='requested' AND product_id=$6 AND quantity=(SELECT quantity FROM inventory.transfer_lines WHERE transfer_id=$2) RETURNING id",
            [
              input.replenishmentId,
              id,
              p.organizationId,
              input.destinationBranch,
              input.sourceBranch,
              input.lines[0]?.productId,
            ],
          );
          if (!updated.length)
            throw new ConflictException(
              "Replenishment does not match this transfer",
            );
        }
        await this.access.audit(
          tx,
          p,
          authBranch,
          "inventory.transfer.requested",
          id,
          requestId,
        );
        return { id, state: "requested" };
      },
    );
  }
  async approve(
    p: IdentityContext,
    id: string,
    event: string,
    requestId: string,
  ) {
    const doc = await this.header(p, id);
    return this.access.command(
      p,
      event,
      "transfer.approve",
      [doc.source_branch],
      "warehouse.transfers.approve",
      { id },
      async (tx) => {
        const current = await this.header(p, id, tx, true);
        if (current.requested_by === p.userId)
          throw new ForbiddenException(
            "A different source-site approver is required",
          );
        if (current.state !== "requested")
          throw new ConflictException("Transfer is not awaiting approval");
        const state = transferNext(current.state, "approve");
        await tx.query(
          "UPDATE inventory.transfers SET state=$2,approved_by=$3,updated_at=now() WHERE id=$1",
          [id, state, p.userId],
        );
        await this.access.audit(
          tx,
          p,
          doc.source_branch,
          "inventory.transfer.approved",
          id,
          requestId,
        );
        return { id, state };
      },
    );
  }
  async cancel(p: IdentityContext, id: string, event: string, requestId: string) {
    const doc = await this.header(p, id);
    return this.access.command(
      p,
      event,
      "transfer.cancel",
      [doc.source_branch],
      "warehouse.transfers.create",
      { id },
      async (tx) => {
        const current = await this.header(p, id, tx, true);
        if (current.requested_by !== p.userId)
          throw new ForbiddenException("Only the transfer requester may cancel it");
        // Cancellation is deliberately limited to unapproved requests. Once
        // approved, the independent approval/dispatch lifecycle must resolve it.
        if (current.state !== "requested")
          throw new ConflictException("Only a requested transfer can be canceled");
        await tx.query(
          "UPDATE inventory.transfers SET state='canceled',updated_at=now() WHERE id=$1",
          [id],
        );
        await tx.query(
          "UPDATE inventory.replenishments SET state='requested',transfer_id=NULL WHERE transfer_id=$1 AND organization_id=$2 AND state='converted'",
          [id, p.organizationId],
        );
        await this.access.audit(
          tx,
          p,
          doc.source_branch,
          "inventory.transfer.canceled",
          id,
          requestId,
        );
        return { id, state: "canceled" };
      },
    );
  }
  async pick(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof transferPickSchema>,
    requestId: string,
  ) {
    const doc = await this.header(p, id);
    return this.access.command(
      p,
      input.sourceEvent,
      "transfer.pick",
      [doc.source_branch],
      "warehouse.transfers.create",
      { id, ...input },
      async (tx) => {
        const current = await this.header(p, id, tx, true);
        if (current.state !== "approved")
          throw new ConflictException(
            "Transfer must be approved before picking",
          );
        const lines = await tx.query<TransferLine>(
          "SELECT l.*,p.unit FROM inventory.transfer_lines l JOIN retail.products p ON p.id=l.product_id WHERE l.transfer_id=$1 ORDER BY l.product_id",
          [id],
        );
        if (
          new Set(input.items.map((i) => i.lineId)).size !==
            input.items.length ||
          input.items.some((i) => !lines.some((l) => l.id === i.lineId))
        )
          throw new BadRequestException("Invalid pick lines");
        let short = false,
          total = 0n;
        for (const line of lines) {
          const quantity = fixed(
            input.items.find((i) => i.lineId === line.id)?.quantity ?? "0",
            3,
          );
          if (
            quantity > fixed(line.quantity, 3) ||
            (line.unit === "each" && quantity % 1000n !== 0n)
          )
            throw new BadRequestException(
              "Pick exceeds requested base quantity",
            );
          if (quantity < fixed(line.quantity, 3)) short = true;
          total += quantity;
        }
        if (total <= 0n || (short && input.note.length < 3))
          throw new BadRequestException(
            "Partial picks require an explicit shortage note",
          );
        await this.ledger.lock(
          tx,
          p.organizationId,
          lines.map((l) => ({
            branchId: doc.source_branch,
            productId: l.product_id,
          })),
        );
        const reserved = await this.ledger.bin(
            tx,
            p.organizationId,
            doc.source_branch,
            "PICKED",
          ),
          legs: Leg[] = [];
        for (const line of lines) {
          const quantity =
            input.items.find((i) => i.lineId === line.id)?.quantity ?? "0";
          if (!fixed(quantity, 3)) continue;
          const allocations = await this.ledger.allocate(
            tx,
            p.organizationId,
            doc.source_branch,
            line.product_id,
            quantity,
          );
          for (const allocation of allocations) {
            const aid = randomUUID();
            await tx.query(
              "INSERT INTO inventory.transfer_allocations(id,organization_id,transfer_id,line_id,product_id,lot_id,source_bin,quantity) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
              [
                aid,
                p.organizationId,
                id,
                line.id,
                line.product_id,
                allocation.lotId,
                allocation.binId,
                allocation.quantity,
              ],
            );
            legs.push(
              {
                branchId: doc.source_branch,
                productId: line.product_id,
                binId: allocation.binId,
                lotId: allocation.lotId,
                quantity: "-" + allocation.quantity,
                key: aid + ":out",
              },
              {
                branchId: doc.source_branch,
                productId: line.product_id,
                binId: reserved,
                lotId: allocation.lotId,
                quantity: allocation.quantity,
                key: aid + ":reserved",
              },
            );
          }
          await tx.query(
            "UPDATE inventory.transfer_lines SET picked_quantity=$2 WHERE id=$1",
            [line.id, quantity],
          );
        }
        await this.ledger.post(
          tx,
          p,
          {
            kind: "transfer_pick",
            event: input.sourceEvent,
            reference: id,
            reason: input.note || "Approved transfer picked",
            requestId,
          },
          legs,
        );
        await tx.query(
          "UPDATE inventory.transfers SET state='picked',pick_note=$2,updated_at=now() WHERE id=$1",
          [id, input.note],
        );
        await this.access.audit(
          tx,
          p,
          doc.source_branch,
          "inventory.transfer.picked",
          id,
          requestId,
        );
        return { id, state: "picked" };
      },
    );
  }
  async dispatch(
    p: IdentityContext,
    id: string,
    event: string,
    requestId: string,
  ) {
    const doc = await this.header(p, id);
    return this.access.command(
      p,
      event,
      "transfer.dispatch",
      [doc.source_branch],
      "warehouse.transfers.create",
      { id },
      async (tx) => {
        const current = await this.header(p, id, tx, true);
        if (current.state !== "picked")
          throw new ConflictException(
            "Transfer must be picked before dispatch",
          );
        const allocations = await tx.query<TransferAllocation>(
          "SELECT * FROM inventory.transfer_allocations WHERE transfer_id=$1 ORDER BY product_id,id",
          [id],
        );
        const reserved = await this.ledger.bin(
            tx,
            p.organizationId,
            doc.source_branch,
            "PICKED",
          ),
          transit = await this.ledger.bin(
            tx,
            p.organizationId,
            doc.source_branch,
            "IN_TRANSIT",
          );
        const legs = allocations.flatMap((a) => [
          {
            branchId: doc.source_branch,
            productId: a.product_id,
            lotId: a.lot_id,
            binId: reserved,
            quantity: "-" + a.quantity,
            key: a.id + ":reserved",
          },
          {
            branchId: doc.source_branch,
            productId: a.product_id,
            lotId: a.lot_id,
            binId: transit,
            quantity: a.quantity,
            key: a.id + ":transit",
          },
        ]);
        await this.ledger.post(
          tx,
          p,
          {
            kind: "transfer_dispatch",
            event,
            reference: id,
            reason: "Transfer dispatched into transit",
            requestId,
          },
          legs,
        );
        await tx.query(
          "UPDATE inventory.transfers SET state='in_transit',updated_at=now() WHERE id=$1",
          [id],
        );
        await this.access.audit(
          tx,
          p,
          doc.source_branch,
          "inventory.transfer.dispatched",
          id,
          requestId,
        );
        return { id, state: "in_transit" };
      },
    );
  }
  async receive(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof transferReceiveSchema>,
    requestId: string,
  ) {
    const doc = await this.header(p, id);
    return this.access.command(
      p,
      input.sourceEvent,
      "transfer.receive",
      [doc.destination_branch],
      "warehouse.transfers.create",
      { id, ...input },
      async (tx) => {
        const current = await this.header(p, id, tx, true);
        if (!["in_transit", "discrepancy"].includes(current.state))
          throw new ConflictException("Transfer is not in transit");
        if (
          new Set(input.items.map((i) => i.allocationId)).size !==
          input.items.length
        )
          throw new BadRequestException("Duplicate allocation");
        const [bin] = await tx.query<{ kind: string }>(
          "SELECT kind FROM inventory.bins WHERE id=$1 AND organization_id=$2 AND branch_id=$3",
          [input.binId, p.organizationId, doc.destination_branch],
        );
        if (!bin || ["reserved", "transit"].includes(bin.kind))
          throw new BadRequestException();
        const allocations = await tx.query<TransferAllocation>(
          `SELECT a.*,p.unit,(l.expires_on IS NULL OR l.expires_on>=(now() AT TIME ZONE br.timezone)::date) AND (NOT COALESCE(pp.expiry_required,false) OR l.expires_on IS NOT NULL) AS eligible FROM inventory.transfer_allocations a JOIN inventory.lots l ON l.id=a.lot_id JOIN retail.products p ON p.id=a.product_id JOIN public."Branch" br ON br.id=$2 LEFT JOIN inventory.product_policies pp ON pp.product_id=a.product_id WHERE a.transfer_id=$1 ORDER BY a.product_id,a.id FOR UPDATE OF a`,
          [id, doc.destination_branch],
        );
        await this.ledger.lock(
          tx,
          p.organizationId,
          allocations.flatMap((a) => [
            { branchId: doc.source_branch, productId: a.product_id },
            { branchId: doc.destination_branch, productId: a.product_id },
          ]),
        );
        const transit = await this.ledger.bin(
            tx,
            p.organizationId,
            doc.source_branch,
            "IN_TRANSIT",
          ),
          hold = await this.ledger.bin(
            tx,
            p.organizationId,
            doc.destination_branch,
            "QUARANTINE",
          ),
          legs: Leg[] = [];
        let received = 0n;
        for (const item of input.items) {
          const a = allocations.find((a) => a.id === item.allocationId);
          if (!a) throw new NotFoundException();
          const good = fixed(item.good, 3),
            held = fixed(item.hold, 3),
            quantity = good + held,
            remaining =
              fixed(a.quantity, 3) -
              fixed(a.received_good, 3) -
              fixed(a.received_hold, 3) -
              fixed(a.lost_quantity, 3);
          if (
            quantity > remaining ||
            (a.unit === "each" && quantity % 1000n !== 0n) ||
            (a.unit === "each" && (good % 1000n !== 0n || held % 1000n !== 0n))
          )
            throw new BadRequestException(
              "Receipt exceeds the outstanding transfer quantity",
            );
          if (good > 0n && (!a.eligible || bin.kind !== "sellable"))
            throw new BadRequestException(
              "Expired/unverified lots must be received into quarantine",
            );
          if (!quantity) continue;
          received += quantity;
          legs.push({
            branchId: doc.source_branch,
            productId: a.product_id,
            lotId: a.lot_id,
            binId: transit,
            quantity: "-" + decimal(quantity, 3),
            key: a.id + ":transit",
          });
          if (good)
            legs.push({
              branchId: doc.destination_branch,
              productId: a.product_id,
              lotId: a.lot_id,
              binId: input.binId,
              quantity: decimal(good, 3),
              key: a.id + ":good",
            });
          if (held)
            legs.push({
              branchId: doc.destination_branch,
              productId: a.product_id,
              lotId: a.lot_id,
              binId: hold,
              quantity: decimal(held, 3),
              key: a.id + ":hold",
            });
          await tx.query(
            "UPDATE inventory.transfer_allocations SET received_good=received_good+$2,received_hold=received_hold+$3 WHERE id=$1",
            [a.id, item.good, item.hold],
          );
        }
        if (!received)
          throw new BadRequestException(
            "At least one positive receipt is required",
          );
        await this.ledger.post(
          tx,
          p,
          {
            kind: "transfer_receive",
            event: input.sourceEvent,
            reference: id,
            reason: input.note,
            requestId,
          },
          legs,
        );
        const [remaining] = await tx.query<{ quantity: string }>(
          "SELECT COALESCE(sum(quantity-received_good-received_hold-lost_quantity),0)::text AS quantity FROM inventory.transfer_allocations WHERE transfer_id=$1",
          [id],
        );
        const state = transferNext(
          current.state,
          "receive",
          fixed(remaining?.quantity ?? "0", 3),
        );
        await tx.query(
          "UPDATE inventory.transfers SET state=$2,updated_at=now() WHERE id=$1",
          [id, state],
        );
        await tx.query(
          "INSERT INTO inventory.transfer_receipts(organization_id,transfer_id,source_event,actor_id,details,note) VALUES($1,$2,$3,$4,$5,$6)",
          [
            p.organizationId,
            id,
            input.sourceEvent,
            p.userId,
            JSON.stringify(input.items),
            input.note,
          ],
        );
        await this.access.audit(
          tx,
          p,
          doc.destination_branch,
          "inventory.transfer.received",
          id,
          requestId,
        );
        return { id, state, remaining: remaining?.quantity ?? "0" };
      },
    );
  }
}
