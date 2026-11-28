import { Inject, Injectable } from "@nestjs/common";
import type { IdentityContext } from "../identity/types.js";
import { canAccessBranch } from "../identity/types.js";
import type { z, inventoryQuerySchema } from "@retail/validation";
import { InventoryAccess } from "./access.js";
type Query = z.infer<typeof inventoryQuerySchema>;
const readPermissions = [
  "inventory.read",
  "warehouse.read",
  "reports.read",
  "purchases.read",
];
@Injectable()
export class InventoryQueries {
  constructor(@Inject(InventoryAccess) readonly access: InventoryAccess) {}
  async branches(p: IdentityContext, directory = false) {
    const rows = await this.access.auth.store.query<{ id: string }>(
      'SELECT b.id,b.code,b.name,COALESCE(s.is_warehouse,false) AS "isWarehouse",COALESCE(s.picking_policy,\'FEFO\') AS "pickingPolicy" FROM public."Branch" b LEFT JOIN inventory.sites s ON s.branch_id=b.id WHERE b."organizationId"=$1 AND b.active=true ORDER BY b.name',
      [p.organizationId],
    );
    return rows.filter((b) =>
      directory
        ? p.permissions.includes("warehouse.transfers.create")
        : readPermissions.some((code) => canAccessBranch(p, code, b.id)) &&
          (!p.terminalId || p.branchId === b.id),
    );
  }
  async bins(p: IdentityContext, branchId: string) {
    await this.access.branch(
      this.access.auth.store,
      p,
      branchId,
      readPermissions,
    );
    return this.access.auth.store.query(
      "SELECT id,code,name,kind FROM inventory.bins WHERE organization_id=$1 AND branch_id=$2 ORDER BY system_bin DESC,code",
      [p.organizationId, branchId],
    );
  }
  async products(p: IdentityContext, input: Query) {
    await this.access.branch(
      this.access.auth.store,
      p,
      input.branchId,
      readPermissions,
    );
    return this.access.auth.store.query(
      "SELECT p.id,p.sku,p.name,p.unit,COALESCE(i.expiry_required,false) AS \"expiryRequired\" FROM retail.products p LEFT JOIN inventory.product_policies i ON i.product_id=p.id WHERE p.organization_id=$1 AND p.active=true AND (lower(p.name) LIKE $2 ESCAPE '!' OR lower(p.sku) LIKE $2 ESCAPE '!') ORDER BY p.name,p.id LIMIT $3",
      [
        p.organizationId,
        input.q.toLowerCase().replace(/[!%_]/g, (m) => "!" + m) + "%",
        input.limit,
      ],
    );
  }
  async stock(p: IdentityContext, input: Query) {
    await this.access.branch(
      this.access.auth.store,
      p,
      input.branchId,
      readPermissions,
    );
    const rows = await this.access.auth.store.query<{ id: string }>(
      'SELECT d.id,d.product_id AS "productId",d.bin_id AS "binId",d.lot_id AS "lotId",d.sku,d.name,d.unit,d.bin_code AS "binCode",d.kind,d.lot_code AS "lotCode",d.expires_on::text AS "expiresOn",d.unit_cost::text AS "unitCost",d.quantity::text,d.available_quantity::text AS available,d.value::text,d.revision::text,d.provenance FROM inventory.stock_detail d WHERE d.organization_id=$1 AND d.branch_id=$2 AND d.quantity>0 AND ($3::uuid IS NULL OR d.product_id=$3) AND ($4::uuid IS NULL OR d.bin_id=$4) AND ($5::uuid IS NULL OR d.id>$5) AND (lower(d.name) LIKE $6 ESCAPE \'!\' OR lower(d.sku) LIKE $6 ESCAPE \'!\') ORDER BY d.id LIMIT $7',
      [
        p.organizationId,
        input.branchId,
        input.productId ?? null,
        input.binId ?? null,
        input.cursor ?? null,
        input.q.toLowerCase().replace(/[!%_]/g, (m) => "!" + m) + "%",
        input.limit + 1,
      ],
    );
    return {
      items: rows.slice(0, input.limit),
      next:
        rows.length > input.limit ? (rows[input.limit - 1]?.id ?? null) : null,
    };
  }
  async movements(p: IdentityContext, input: Query) {
    await this.access.branch(
      this.access.auth.store,
      p,
      input.branchId,
      readPermissions,
    );
    const rows = await this.access.auth.store.query<{ id: string }>(
      'SELECT m.id,m.product_id AS "productId",m.bin_id AS "binId",m.lot_id AS "lotId",p.sku,p.name,b.code AS "binCode",l.code AS "lotCode",m.kind,m.quantity::text,m.unit_cost::text AS "unitCost",m.reference_id AS "referenceId",m.source_event AS "sourceEvent",m.reason,m.occurred_at AS "occurredAt",m.actor_id AS "actorId" FROM inventory.movements m JOIN retail.products p ON p.id=m.product_id JOIN inventory.bins b ON b.id=m.bin_id JOIN inventory.lots l ON l.id=m.lot_id WHERE m.organization_id=$1 AND m.branch_id=$2 AND ($3::uuid IS NULL OR m.product_id=$3) AND ($4::uuid IS NULL OR m.bin_id=$4) AND ($5::uuid IS NULL OR (m.occurred_at,m.id)<(SELECT occurred_at,id FROM inventory.movements WHERE id=$5 AND organization_id=$1 AND branch_id=$2)) ORDER BY m.occurred_at DESC,m.id DESC LIMIT $6',
      [
        p.organizationId,
        input.branchId,
        input.productId ?? null,
        input.binId ?? null,
        input.cursor ?? null,
        input.limit + 1,
      ],
    );
    return {
      items: rows.slice(0, input.limit),
      next:
        rows.length > input.limit ? (rows[input.limit - 1]?.id ?? null) : null,
    };
  }
  async dashboard(p: IdentityContext, branchId: string) {
    await this.access.branch(
      this.access.auth.store,
      p,
      branchId,
      readPermissions,
    );
    const [result] = await this.access.auth.store.query(
      `SELECT COALESCE(sum(d.available_quantity),0)::text AS available,COALESCE(sum(d.quantity),0)::text AS physical,COALESCE(sum(CASE WHEN d.kind='reserved' THEN d.quantity ELSE 0 END),0)::text AS reserved,COALESCE(sum(CASE WHEN d.kind='transit' THEN d.quantity ELSE 0 END),0)::text AS "inTransit",COALESCE(sum(CASE WHEN d.kind IN ('quarantine','damaged') THEN d.quantity ELSE 0 END),0)::text AS held,COALESCE(sum(d.value),0)::text AS "knownValue",COALESCE(sum(CASE WHEN d.unit_cost IS NULL THEN d.quantity ELSE 0 END),0)::text AS "unknownCostQuantity",count(DISTINCT CASE WHEN d.expired AND d.quantity>0 THEN d.lot_id END)::text AS "expiredLots",(SELECT count(*)::text FROM inventory.reorder_rules r LEFT JOIN inventory.availability a ON a.branch_id=r.branch_id AND a.product_id=r.product_id WHERE r.organization_id=$1 AND r.branch_id=$2 AND COALESCE(a.quantity,0)<=r.minimum) AS "lowStock",(SELECT count(*)::text FROM inventory.transfers t WHERE t.organization_id=$1 AND (t.source_branch=$2 OR t.destination_branch=$2) AND t.state NOT IN ('completed','completed_with_loss','canceled')) AS "openTransfers" FROM inventory.stock_detail d WHERE d.organization_id=$1 AND d.branch_id=$2`,
      [p.organizationId, branchId],
    );
    return result;
  }
  async documents(
    p: IdentityContext,
    branchId: string,
    kind: "grns" | "transfers" | "counts" | "adjustments" | "replenishments",
  ) {
    await this.access.branch(
      this.access.auth.store,
      p,
      branchId,
      readPermissions,
    );
    const table =
      kind === "grns"
        ? "inventory.grns"
        : kind === "transfers"
          ? "inventory.transfers"
          : kind === "counts"
            ? "inventory.counts"
            : kind === "adjustments"
              ? "inventory.adjustments"
              : "inventory.replenishments";
    const predicate =
      kind === "transfers"
        ? "(d.source_branch=$2 OR d.destination_branch=$2)"
        : "d.branch_id=$2";
    return this.access.auth.store.query(
      `SELECT d.*,${kind === "replenishments" ? "p.unit," : ""}${kind === "transfers" ? "s.name AS source_name,t.name AS destination_name" : "b.name AS branch_name"} FROM ${table} d ${kind === "replenishments" ? "JOIN retail.products p ON p.id=d.product_id" : ""} ${kind === "transfers" ? 'JOIN public."Branch" s ON s.id=d.source_branch JOIN public."Branch" t ON t.id=d.destination_branch' : 'JOIN public."Branch" b ON b.id=d.branch_id'} WHERE d.organization_id=$1 AND ${predicate} ORDER BY d.created_at DESC,d.id DESC LIMIT 100`,
      [p.organizationId, branchId],
    );
  }
  async report(
    p: IdentityContext,
    input: Query,
    type:
      | "valuation"
      | "variance"
      | "shrinkage"
      | "tieout"
      | "low-stock"
      | "expiry",
  ) {
    await this.access.branch(
      this.access.auth.store,
      p,
      input.branchId,
      readPermissions,
    );
    const params = [p.organizationId, input.branchId];
    if (type === "valuation")
      return this.access.auth.store.query(
        'SELECT product_id AS "productId",sku,name,unit,kind,sum(quantity)::text AS quantity,sum(CASE WHEN unit_cost IS NULL THEN quantity ELSE 0 END)::text AS "unknownCostQuantity",sum(value)::text AS "knownValue" FROM inventory.stock_detail WHERE organization_id=$1 AND branch_id=$2 AND quantity>0 GROUP BY product_id,sku,name,unit,kind ORDER BY sku,kind LIMIT 1000',
        params,
      );
    if (type === "tieout")
      return this.access.auth.store.query(
        'SELECT p.id,p.product_id AS "productId",p.bin_id AS "binId",p.lot_id AS "lotId",p.quantity::text AS projected,COALESCE(sum(m.quantity),0)::text AS ledger,(p.quantity-COALESCE(sum(m.quantity),0))::text AS difference FROM inventory.positions p LEFT JOIN inventory.movements m ON m.bin_id=p.bin_id AND m.lot_id=p.lot_id WHERE p.organization_id=$1 AND p.branch_id=$2 GROUP BY p.id HAVING p.quantity<>COALESCE(sum(m.quantity),0) ORDER BY p.id LIMIT 1000',
        params,
      );
    if (type === "low-stock")
      return this.access.auth.store.query(
        'SELECT r.id,r.product_id AS "productId",p.sku,p.name,p.unit,r.minimum::text,r.target::text,COALESCE(a.quantity,0)::text AS available,GREATEST(r.target-COALESCE(a.quantity,0),0)::text AS suggested,r.source_branch AS "sourceBranch",b.name AS "sourceName" FROM inventory.reorder_rules r JOIN retail.products p ON p.id=r.product_id JOIN public."Branch" b ON b.id=r.source_branch LEFT JOIN inventory.availability a ON a.branch_id=r.branch_id AND a.product_id=r.product_id WHERE r.organization_id=$1 AND r.branch_id=$2 AND COALESCE(a.quantity,0)<=r.minimum ORDER BY p.sku LIMIT 1000',
        params,
      );
    if (type === "expiry")
      return this.access.auth.store.query(
        'SELECT d.id,d.product_id AS "productId",d.sku,d.name,d.bin_code AS "binCode",d.kind,d.lot_code AS "lotCode",d.expires_on::text AS "expiresOn",d.quantity::text,d.available_quantity::text AS available,d.unit_cost::text AS "unitCost",d.value::text,d.expired FROM inventory.stock_detail d JOIN public."Branch" b ON b.id=d.branch_id WHERE d.organization_id=$1 AND d.branch_id=$2 AND d.quantity>0 AND d.expires_on<=(now() AT TIME ZONE b.timezone)::date+$3::integer ORDER BY d.expires_on,d.id LIMIT 1000',
        [...params, input.days],
      );
    if (type === "variance")
      return this.access.auth.store.query(
        'SELECT c.id AS "countId",c.kind,c.state,c.created_at AS "createdAt",p.sku,p.name,b.code AS "binCode",l.code AS "lotCode",cl.expected_quantity::text AS expected,cl.counted_quantity::text AS counted,(cl.counted_quantity-cl.expected_quantity)::text AS variance,round((cl.counted_quantity-cl.expected_quantity)*l.unit_cost,4)::text AS "varianceValue",c.reason FROM inventory.counts c JOIN inventory.count_lines cl ON cl.count_id=c.id JOIN inventory.positions q ON q.id=cl.position_id JOIN retail.products p ON p.id=q.product_id JOIN inventory.bins b ON b.id=q.bin_id JOIN inventory.lots l ON l.id=q.lot_id WHERE c.organization_id=$1 AND c.branch_id=$2 AND c.created_at>=now()-$3*interval \'1 day\' ORDER BY c.created_at DESC,p.sku LIMIT 1000',
        [...params, input.days],
      );
    return this.access.auth.store.query(
      "SELECT p.sku,p.name,m.kind,m.reason,sum(-m.quantity)::text AS \"lostQuantity\",sum(CASE WHEN m.unit_cost IS NULL THEN -m.quantity ELSE 0 END)::text AS \"unknownCostQuantity\",sum(round(-m.quantity*m.unit_cost,4))::text AS \"knownValue\" FROM inventory.movements m JOIN retail.products p ON p.id=m.product_id WHERE m.organization_id=$1 AND m.branch_id=$2 AND m.kind IN ('adjustment','stocktake','transfer_loss') AND m.quantity<0 AND m.occurred_at>=now()-$3*interval '1 day' GROUP BY p.sku,p.name,m.kind,m.reason ORDER BY p.sku LIMIT 1000",
      [...params, input.days],
    );
  }
}
