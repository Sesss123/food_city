import { InventoryFault } from "./errors.js";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { Sql } from "../identity/store.js";
import type { IdentityContext } from "../identity/types.js";
import { decimal, fixed, pickOrder, signedQuantity } from "./math.js";
export interface Leg {
  branchId: string;
  productId: string;
  binId: string;
  lotId: string;
  quantity: string;
  key: string;
  originId?: string | undefined;
}
export interface Posting {
  kind: string;
  event: string;
  reference: string;
  reason: string;
  requestId: string;
  approvalId?: string | null;
}
export interface Allocation extends Record<string, unknown> {
  id: string;
  binId: string;
  lotId: string;
  quantity: string;
  unitCost: string | null;
  expiresOn: string | null;
}
@Injectable()
export class InventoryLedger {
  async ensureBranch(tx: Sql, organizationId: string, branchId: string) {
    await tx.query(
      "INSERT INTO inventory.sites(branch_id,organization_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [branchId, organizationId],
    );
    for (const [code, name, kind] of [
      ["SALES", "Unallocated sales stock", "sellable"],
      ["PICKED", "Picked and reserved", "reserved"],
      ["IN_TRANSIT", "Goods in transit", "transit"],
      ["QUARANTINE", "Inspection / expiry quarantine", "quarantine"],
      ["DAMAGED", "Damaged stock", "damaged"],
    ])
      await tx.query(
        "INSERT INTO inventory.bins(organization_id,branch_id,code,name,kind,system_bin) VALUES($1,$2,$3,$4,$5,true) ON CONFLICT(branch_id,code) DO NOTHING",
        [organizationId, branchId, code, name, kind],
      );
  }
  async bin(tx: Sql, org: string, branch: string, code: string) {
    await this.ensureBranch(tx, org, branch);
    const [bin] = await tx.query<{ id: string }>(
      "SELECT id FROM inventory.bins WHERE organization_id=$1 AND branch_id=$2 AND code=$3 AND system_bin=true",
      [org, branch, code],
    );
    if (!bin) throw new NotFoundException("System bin not configured");
    return bin.id;
  }
  async lock(
    tx: Sql,
    org: string,
    keys: { branchId: string; productId: string }[],
  ) {
    for (const key of [
      ...new Set(
        keys.map(
          (k) => "inventory:" + org + ":" + k.branchId + ":" + k.productId,
        ),
      ),
    ].sort())
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        key,
      ]);
  }
  async allocate(
    tx: Sql,
    org: string,
    branch: string,
    product: string,
    quantity: string,
  ): Promise<Allocation[]> {
    await this.lock(tx, org, [{ branchId: branch, productId: product }]);
    await this.ensureBranch(tx, org, branch);
    const [site] = await tx.query<{ picking_policy: "FIFO" | "FEFO" }>(
      "SELECT picking_policy FROM inventory.sites WHERE branch_id=$1",
      [branch],
    );
    const rows = await tx.query<Allocation>(
      `SELECT p.id,p.bin_id AS "binId",p.lot_id AS "lotId",p.quantity::text,l.unit_cost::text AS "unitCost",l.expires_on::text AS "expiresOn" FROM inventory.positions p JOIN inventory.bins b ON b.id=p.bin_id JOIN inventory.lots l ON l.id=p.lot_id JOIN public."Branch" br ON br.id=p.branch_id LEFT JOIN inventory.product_policies pp ON pp.product_id=p.product_id WHERE p.organization_id=$1 AND p.branch_id=$2 AND p.product_id=$3 AND p.quantity>0 AND b.kind='sellable' AND (l.expires_on IS NULL OR l.expires_on>=(now() AT TIME ZONE br.timezone)::date) AND (NOT COALESCE(pp.expiry_required,false) OR l.expires_on IS NOT NULL) ORDER BY ${pickOrder(site?.picking_policy ?? "FEFO")}`,
      [org, branch, product],
    );
    let remaining = fixed(quantity, 3);
    if (remaining <= 0n) throw new BadRequestException();
    const allocations: Allocation[] = [];
    for (const row of rows) {
      if (remaining === 0n) break;
      const available = fixed(row.quantity, 3),
        take = remaining < available ? remaining : available;
      allocations.push({ ...row, quantity: decimal(take, 3) });
      remaining -= take;
    }
    if (remaining > 0n) throw new InventoryFault("INVENTORY_STOCK_UNAVAILABLE");
    return allocations;
  }
  async post(tx: Sql, p: IdentityContext, posting: Posting, legs: Leg[]) {
    await this.lock(tx, p.organizationId, legs);
    const totals = new Map<
      string,
      { branchId: string; productId: string; quantity: bigint }
    >();
    for (const leg of legs) {
      const quantity = signedQuantity(leg.quantity);
      if (quantity === 0n) continue;
      const [bin] = await tx.query<{ kind: string }>(
        "SELECT kind FROM inventory.bins WHERE id=$1 AND organization_id=$2 AND branch_id=$3",
        [leg.binId, p.organizationId, leg.branchId],
      );
      if (!bin) throw new NotFoundException();
      await tx.query(
        "INSERT INTO inventory.movements(organization_id,branch_id,product_id,bin_id,lot_id,quantity,kind,source_event,reference_id,leg_key,origin_id,actor_id,request_id,approval_id,reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)",
        [
          p.organizationId,
          leg.branchId,
          leg.productId,
          leg.binId,
          leg.lotId,
          leg.quantity,
          posting.kind,
          posting.event,
          posting.reference,
          leg.key,
          leg.originId ?? null,
          p.userId,
          posting.requestId,
          posting.approvalId ?? null,
          posting.reason,
        ],
      );
      if (bin.kind === "sellable") {
        const key = leg.branchId + ":" + leg.productId,
          previous = totals.get(key);
        totals.set(key, {
          branchId: leg.branchId,
          productId: leg.productId,
          quantity: (previous?.quantity ?? 0n) + quantity,
        });
      }
    }
    const kind =
      posting.kind === "sale"
        ? "sale"
        : posting.kind === "refund"
          ? "refund"
          : posting.kind === "grn"
            ? "receipt"
            : "adjustment";
    for (const total of totals.values())
      if (total.quantity !== 0n)
        await tx.query(
          "INSERT INTO retail.stock_movements(id,organization_id,branch_id,product_id,quantity,kind,reference_id,external_reference) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
          [
            randomUUID(),
            p.organizationId,
            total.branchId,
            total.productId,
            decimal(total.quantity, 3),
            kind,
            ["sale", "refund", "grn"].includes(posting.kind)
              ? posting.reference
              : posting.event,
            posting.reason.slice(0, 100),
          ],
        );
  }
  async issue(
    tx: Sql,
    p: IdentityContext,
    branch: string,
    lines: { productId: string; quantity: string }[],
    saleId: string,
    requestId: string,
  ) {
    await this.lock(
      tx,
      p.organizationId,
      lines.map((l) => ({ branchId: branch, productId: l.productId })),
    );
    const legs: Leg[] = [];
    for (const line of [...lines].sort((a, b) =>
      a.productId.localeCompare(b.productId),
    )) {
      const allocations = await this.allocate(
        tx,
        p.organizationId,
        branch,
        line.productId,
        line.quantity,
      );
      for (const a of allocations)
        legs.push({
          branchId: branch,
          productId: line.productId,
          binId: a.binId,
          lotId: a.lotId,
          quantity: "-" + a.quantity,
          key: line.productId + ":" + a.id,
        });
    }
    await this.post(
      tx,
      p,
      {
        kind: "sale",
        event: saleId,
        reference: saleId,
        reason: "Checkout committed",
        requestId,
      },
      legs,
    );
  }
  async returns(
    tx: Sql,
    p: IdentityContext,
    branch: string,
    items: { productId: string; quantity: string }[],
    saleId: string,
    refundId: string,
    restock: boolean,
    requestId: string,
  ) {
    await this.lock(
      tx,
      p.organizationId,
      items.map((i) => ({ branchId: branch, productId: i.productId })),
    );
    const legs: Leg[] = [];
    for (const item of [...items].sort((a, b) =>
      a.productId.localeCompare(b.productId),
    )) {
      const rows = await tx.query<{
        id: string;
        lot_id: string;
        quantity: string;
        remaining: string;
        eligible: boolean;
      }>(
        `SELECT m.id,m.lot_id,m.quantity::text,(-m.quantity-COALESCE((SELECT sum(r.quantity) FROM inventory.movements r WHERE r.origin_id=m.id),0))::text AS remaining,(l.expires_on IS NULL OR l.expires_on>=(now() AT TIME ZONE br.timezone)::date) AND (NOT COALESCE(pp.expiry_required,false) OR l.expires_on IS NOT NULL) AS eligible FROM inventory.movements m JOIN inventory.lots l ON l.id=m.lot_id JOIN public."Branch" br ON br.id=m.branch_id LEFT JOIN inventory.product_policies pp ON pp.product_id=m.product_id WHERE m.organization_id=$1 AND m.kind='sale' AND m.reference_id=$2 AND m.product_id=$3 ORDER BY m.occurred_at,m.id`,
        [p.organizationId, saleId, item.productId],
      );
      let remaining = fixed(item.quantity, 3);
      if (!rows.length) {
        const lot = randomUUID();
        await tx.query(
          "INSERT INTO inventory.lots(id,organization_id,product_id,code,provenance,source_event) VALUES($1,$2,$3,'UNVERIFIED-RETURN','return',$4)",
          [lot, p.organizationId, item.productId, refundId],
        );
        legs.push({
          branchId: branch,
          productId: item.productId,
          binId: await this.bin(tx, p.organizationId, branch, "QUARANTINE"),
          lotId: lot,
          quantity: item.quantity,
          key: item.productId + ":legacy-return",
        });
        continue;
      }
      for (const row of rows) {
        if (!remaining) break;
        const available = fixed(row.remaining, 3),
          take = remaining < available ? remaining : available;
        if (take === 0n) continue;
        const code = !restock
          ? "DAMAGED"
          : row.eligible && rows.length === 1
            ? "SALES"
            : "QUARANTINE";
        legs.push({
          branchId: branch,
          productId: item.productId,
          binId: await this.bin(tx, p.organizationId, branch, code),
          lotId: row.lot_id,
          quantity: decimal(take, 3),
          key: item.productId + ":" + row.id,
          originId: row.id,
        });
        remaining -= take;
      }
      if (remaining > 0n)
        throw new ConflictException("Return exceeds original lot allocations");
    }
    await this.post(
      tx,
      p,
      {
        kind: "refund",
        event: refundId,
        reference: refundId,
        reason: restock
          ? "Returned against original sale; multi-lot/expired goods require inspection"
          : "Returned goods held as damaged pending disposition",
        requestId,
      },
      legs,
    );
  }
}
