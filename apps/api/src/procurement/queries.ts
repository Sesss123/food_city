import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { procurementQuerySchema, type z } from "@retail/validation";
import type { IdentityContext } from "../identity/types.js";
import { canAccessBranch } from "../identity/types.js";
import { ProcurementBase, readPermissions } from "./base.js";
type Query = z.infer<typeof procurementQuerySchema>;
@Injectable()
export class PurchasingQueries {
  constructor(@Inject(ProcurementBase) readonly b: ProcurementBase) {}
  async list(
    p: IdentityContext,
    kind: "suppliers" | "documents" | "agreements" | "payables",
    q: Query,
  ) {
    const tx = this.b.access.auth.store;
    await this.b.access.branch(
      tx,
      p,
      q.branchId,
      kind === "payables" ? ["finance.read"] : readPermissions,
    );
    if (
      kind === "documents" &&
      q.kind &&
      ["invoice", "credit", "payment"].includes(q.kind)
    )
      this.b.access.scope(p, q.branchId, "finance.read");
    const financial = canAccessBranch(p, "finance.read", q.branchId),
      search = "%" + q.q.toLowerCase().replace(/[!%_]/g, (s) => "!" + s) + "%",
      direction = q.direction === "asc" ? "ASC" : "DESC";
    const table =
      kind === "suppliers"
        ? "procurement.suppliers d"
        : kind === "agreements"
          ? "procurement.agreements d JOIN procurement.suppliers s ON s.id=d.supplier_id JOIN retail.products p ON p.id=d.product_id"
          : kind === "payables"
            ? "procurement.payables d JOIN procurement.documents i ON i.id=d.invoice_id JOIN procurement.suppliers s ON s.id=d.supplier_id"
            : "procurement.documents d JOIN procurement.suppliers s ON s.id=d.supplier_id";
    const where =
      kind === "suppliers"
        ? `d.organization_id=$1 AND (lower(d.name) LIKE $2 ESCAPE '!' OR lower(d.code) LIKE $2 ESCAPE '!')`
        : kind === "agreements"
          ? `d.organization_id=$1 AND (lower(s.name) LIKE $2 ESCAPE '!' OR lower(p.sku) LIKE $2 ESCAPE '!') AND ($3::uuid IS NULL OR d.supplier_id=$3)`
          : kind === "payables"
            ? `d.organization_id=$1 AND d.branch_id=$3 AND (lower(s.name) LIKE $2 ESCAPE '!' OR lower(i.reference) LIKE $2 ESCAPE '!')`
            : `d.organization_id=$1 AND d.branch_id=$4 AND (lower(s.name) LIKE $2 ESCAPE '!' OR lower(d.reference) LIKE $2 ESCAPE '!') AND ($3::uuid IS NULL OR d.supplier_id=$3) AND ($5::text IS NULL OR d.kind=$5) AND ($6::text IS NULL OR d.state=$6) AND ($7::boolean OR d.kind NOT IN ('invoice','credit','payment'))`;
    const values: unknown[] =
      kind === "suppliers"
        ? [p.organizationId, search]
        : kind === "agreements"
          ? [p.organizationId, search, q.supplierId ?? null]
          : kind === "payables"
            ? [p.organizationId, search, q.branchId]
            : [
                p.organizationId,
                search,
                q.supplierId ?? null,
                q.branchId,
                q.kind ?? null,
                q.state ?? null,
                financial,
              ];
    // Use a shared fixed parameter set for COUNT and page to keep optional filters consistent.
    const baseSql = `FROM ${table} WHERE ${where}`;
    const count = await tx.query<{ total: string }>(
      `SELECT count(*)::text AS total ${baseSql}`,
      values,
    );
    const order =
      q.sort === "name"
        ? kind === "suppliers"
          ? "d.name"
          : kind === "agreements"
            ? "p.name"
            : "s.name"
        : q.sort === "reference" && kind === "documents"
          ? "d.reference"
          : "d.created_at";
    const select =
      kind === "suppliers"
        ? "d.*"
        : kind === "agreements"
          ? "d.*,s.name AS supplier,p.sku,p.name AS product,d.unit_cost::text,d.minimum_quantity::text,d.starts_on::text,d.ends_on::text"
          : kind === "payables"
            ? `d.*,s.name AS supplier,i.reference,(SELECT sum(amount)::text FROM procurement.ap_entries WHERE payable_id=d.id) AS outstanding,d.amount::text,d.due_on::text`
            : "d.*,s.name AS supplier,d.total::text,d.due_on::text,d.expected_on::text";
    return {
      items: await tx.query(
        `SELECT ${select} ${baseSql} ORDER BY ${order} ${direction},d.id ${direction} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, q.limit, (q.page - 1) * q.limit],
      ),
      total: Number(count[0]?.total ?? 0),
    };
  }
  async supplier(p: IdentityContext, id: string, branch: string) {
    const tx = this.b.access.auth.store;
    await this.b.access.branch(tx, p, branch, readPermissions);
    const [supplier] = await tx.query(
      "SELECT * FROM procurement.suppliers WHERE id=$1 AND organization_id=$2",
      [id, p.organizationId],
    );
    if (!supplier) throw new NotFoundException();
    return {
      ...supplier,
      contacts: await tx.query(
        "SELECT * FROM procurement.contacts WHERE supplier_id=$1 ORDER BY name",
        [id],
      ),
      history: await tx.query(
        "SELECT id,snapshot,created_at FROM procurement.supplier_history WHERE supplier_id=$1 ORDER BY created_at DESC LIMIT 100",
        [id],
      ),
    };
  }
  async document(p: IdentityContext, id: string) {
    const doc = await this.b.doc(p, id),
      tx = this.b.access.auth.store;
    return {
      ...doc,
      lines: await this.b.lines(tx, id),
      decisions: await tx.query(
        "SELECT step,actor_id,approved,note,created_at FROM procurement.decisions WHERE document_id=$1 ORDER BY step",
        [id],
      ),
      events: await tx.query(
        "SELECT action,note,details,created_at FROM procurement.events WHERE document_id=$1 ORDER BY created_at DESC LIMIT 100",
        [id],
      ),
      files: await tx.query(
        "SELECT id,name,mime,sha256 FROM procurement.files WHERE document_id=$1 ORDER BY created_at",
        [id],
      ),
      deliveries: await tx.query(
        "SELECT d.id,d.grn_id,d.delivery_reference,g.state FROM procurement.deliveries d JOIN inventory.grns g ON g.id=d.grn_id WHERE order_id=$1 ORDER BY d.created_at",
        [id],
      ),
      matches:
        doc.kind === "invoice"
          ? await tx.query(
              "SELECT matched,evidence,created_at FROM procurement.matches WHERE invoice_id=$1 ORDER BY created_at DESC LIMIT 20",
              [id],
            )
          : [],
    };
  }
  async notifications(p: IdentityContext, branch: string) {
    await this.b.access.branch(
      this.b.access.auth.store,
      p,
      branch,
      readPermissions,
    );
    const rows = await this.b.access.auth.store.query<{
      id: string;
      created_by: string;
      kind: string;
      permission: string;
    }>(
      "SELECT d.id,d.reference,d.kind,d.total::text,d.created_by,d.created_at,d.approval_steps->>(SELECT count(*)::int FROM procurement.decisions a WHERE a.document_id=d.id AND a.approved=true) AS permission FROM procurement.documents d WHERE d.organization_id=$1 AND d.branch_id=$2 AND d.state='pending' ORDER BY d.created_at LIMIT 200",
      [p.organizationId, branch],
    );
    return rows.filter(
      (row) =>
        row.created_by !== p.userId &&
        canAccessBranch(p, row.permission, branch) &&
        (!["payment", "credit"].includes(row.kind) ||
          canAccessBranch(p, "finance.read", branch)),
    );
  }
  async report(
    p: IdentityContext,
    branch: string,
    type: "performance" | "suggestions",
  ) {
    const tx = this.b.access.auth.store;
    await this.b.access.branch(tx, p, branch, [
      "purchases.read",
      "reports.read",
    ]);
    if (type === "performance")
      return tx.query(
        `SELECT s.id,s.name,count(DISTINCT d.id)::text AS deliveries,count(DISTINCT CASE WHEN g.state='received' THEN d.id END)::text AS completed_deliveries,count(DISTINCT CASE WHEN d.expected_on IS NOT NULL AND g.state='received' AND (SELECT max(r.created_at)::date FROM inventory.receipts r WHERE r.grn_id=g.id)>d.expected_on THEN d.id END)::text AS late_deliveries,COALESCE(sum(l.approved_quantity),0)::text AS planned,COALESCE(sum(l.received_quantity),0)::text AS received,(SELECT count(*)::text FROM procurement.documents i WHERE i.supplier_id=s.id AND i.branch_id=$2 AND i.kind='invoice' AND i.state='disputed') AS disputed_invoices FROM procurement.suppliers s LEFT JOIN procurement.documents po ON po.supplier_id=s.id AND po.kind='order' AND po.branch_id=$2 LEFT JOIN procurement.deliveries d ON d.order_id=po.id LEFT JOIN inventory.grns g ON g.id=d.grn_id LEFT JOIN inventory.grn_lines l ON l.grn_id=g.id WHERE s.organization_id=$1 GROUP BY s.id ORDER BY s.name LIMIT 1000`,
        [p.organizationId, branch],
      );
    return tx.query(
      `SELECT r.product_id,p.sku,p.name,p.unit,COALESCE(a.quantity,0)::text AS available,r.minimum::text,r.target::text,GREATEST(r.target-COALESCE(a.quantity,0)-COALESCE((SELECT sum(ol.quantity) FROM procurement.lines ol JOIN procurement.documents o ON o.id=ol.document_id WHERE ol.product_id=p.id AND o.branch_id=r.branch_id AND o.kind='order' AND o.state IN ('pending','approved')),0)+COALESCE((SELECT sum(gl.received_quantity) FROM procurement.delivery_lines dl JOIN procurement.lines ol ON ol.id=dl.order_line_id JOIN procurement.documents o ON o.id=ol.document_id JOIN inventory.grn_lines gl ON gl.id=dl.grn_line_id WHERE ol.product_id=p.id AND o.branch_id=r.branch_id AND o.state='approved'),0),0)::text AS suggested,q.id AS agreement_id,q.supplier_id,q.supplier_sku,q.unit_cost::text,q.minimum_quantity::text,q.lead_days,s.name AS supplier FROM inventory.reorder_rules r JOIN retail.products p ON p.id=r.product_id LEFT JOIN inventory.availability a ON a.branch_id=r.branch_id AND a.product_id=r.product_id LEFT JOIN LATERAL(SELECT * FROM procurement.agreements q WHERE q.product_id=p.id AND q.organization_id=$1 AND EXISTS(SELECT 1 FROM procurement.suppliers active_supplier WHERE active_supplier.id=q.supplier_id AND active_supplier.active) AND current_date BETWEEN q.starts_on AND q.ends_on ORDER BY q.unit_cost,q.created_at DESC LIMIT 1) q ON true LEFT JOIN procurement.suppliers s ON s.id=q.supplier_id AND s.active WHERE r.organization_id=$1 AND r.branch_id=$2 AND COALESCE(a.quantity,0)<=r.minimum ORDER BY p.sku LIMIT 1000`,
      [p.organizationId, branch],
    );
  }
}
