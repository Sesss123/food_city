import {
  Inject,
  Injectable,
  BadRequestException,
  NotFoundException,
} from "@nestjs/common";
import { financeQuery, type z } from "@retail/validation";
import { InventoryAccess } from "../inventory/access.js";
import { CommerceRules } from "../commerce/rules.js";
import type { IdentityContext } from "../identity/types.js";
type Q = z.infer<typeof financeQuery>;
@Injectable()
export class FinanceQueries {
  async branches(p: IdentityContext) {
    const rows = await this.access.auth.store.query<{
      id: string;
      code: string;
      name: string;
    }>(
      'SELECT id,code,name FROM public."Branch" WHERE "organizationId"=$1 AND active ORDER BY name',
      [p.organizationId],
    );
    return rows.filter(
      (row) =>
        (!p.terminalId || p.branchId === row.id) &&
        [
          "finance.read",
          "loyalty.manage",
          "promotions.manage",
          "settings.manage",
          "settings.read",
        ].some((permission) => {
          try {
            this.access.scope(p, row.id, permission);
            return true;
          } catch {
            return false;
          }
        }),
    );
  }
  async products(p: IdentityContext, q: Q) {
    await this.access.branch(this.access.auth.store, p, q.branchId, [
      "finance.read",
      "loyalty.manage",
      "promotions.manage",
      "settings.manage",
      "settings.read",
    ]);
    return this.access.auth.store.query(
      "SELECT id,sku,name,unit FROM retail.products WHERE organization_id=$1 AND active AND (lower(name) LIKE $2 ESCAPE '!' OR lower(sku) LIKE $2 ESCAPE '!') ORDER BY name,id LIMIT $3",
      [
        p.organizationId,
        q.q.toLowerCase().replace(/[!%_]/g, (v) => "!" + v) + "%",
        q.limit,
      ],
    );
  }
  constructor(
    @Inject(InventoryAccess) readonly access: InventoryAccess,
    @Inject(CommerceRules) readonly rules: CommerceRules,
  ) {}
  async list(p: IdentityContext, kind: string, q: Q) {
    const finance = [
        "accounts",
        "periods",
        "journals",
        "mappings",
        "period-actions",
        "credit-limits",
      ].includes(kind),
      tx = this.access.auth.store;
    await this.access.branch(
      tx,
      p,
      q.branchId,
      finance
        ? ["finance.read"]
        : ["loyalty.manage", "promotions.manage", "settings.read"],
    );
    const tables: Record<string, string> = {
      accounts: "finance.accounts",
      periods: "finance.periods",
      journals: "finance.journals",
      mappings: "finance.mappings",
      "period-actions": "finance.period_actions",
      "credit-limits": "finance.credit_limits",
      taxes: "commerce.tax_rules",
      campaigns: "commerce.campaigns",
      "loyalty-policies": "commerce.loyalty_policies",
      members: "commerce.members",
    };
    const table = tables[kind];
    if (!table) throw new BadRequestException();
    const scoped = !["accounts", "loyalty-policies", "members"].includes(kind);
    let where =
      kind === "period-actions"
        ? "d.organization_id=$1 AND EXISTS(SELECT 1 FROM finance.periods p WHERE p.id=d.period_id AND p.branch_id=$2)"
        : scoped
          ? "d.organization_id=$1 AND d.branch_id=$2"
          : "d.organization_id=$1";
    const params: unknown[] = [p.organizationId];
    if (scoped) params.push(q.branchId);
    if (kind === "journals" && q.q) {
      params.push("%" + q.q.replace(/[!%_]/g, (v) => "!" + v) + "%");
      where += " AND d.source_ref ILIKE $" + params.length + " ESCAPE '!'";
    }
    const [count] = await tx.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${table} d WHERE ${where}`,
      params,
    );
    return {
      items: await tx.query(
        `SELECT d.* FROM ${table} d WHERE ${where} ORDER BY ${["mappings", "credit-limits", "members"].includes(kind) ? (kind === "mappings" ? "d.role" : kind === "members" ? "d.customer_id" : "d.customer_id") : "d.id"} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, q.limit, (q.page - 1) * q.limit],
      ),
      total: Number(count?.count ?? 0),
    };
  }
  async journal(p: IdentityContext, id: string) {
    const tx = this.access.auth.store;
    const [journal] = await tx.query<{ branch_id: string }>(
      "SELECT * FROM finance.journals WHERE id=$1 AND organization_id=$2",
      [id, p.organizationId],
    );
    if (!journal) throw new NotFoundException();
    await this.access.branch(tx, p, journal.branch_id, "finance.read");
    return {
      ...journal,
      lines: await tx.query(
        "SELECT l.id,a.code,a.name,a.category,a.control,l.account_id,l.customer_id,l.supplier_id,l.debit::text,l.credit::text FROM finance.lines l JOIN finance.accounts a ON a.id=l.account_id WHERE journal_id=$1 ORDER BY a.code,l.id",
        [id],
      ),
    };
  }
  async customer(p: IdentityContext, q: Q) {
    if (!q.customerId) throw new BadRequestException();
    await this.access.branch(this.access.auth.store, p, q.branchId, [
      "loyalty.manage",

    ]);
    const tx = this.access.auth.store;
    const [customer] = await tx.query(
      'SELECT c.id,c.name,c.member_code,c.phone,c.points::text AS "legacyPoints",m.consent,m.consent_reference,m.retention_until,m.anonymized_at FROM retail.customers c LEFT JOIN commerce.members m ON m.customer_id=c.id WHERE c.id=$1 AND c.organization_id=$2',
      [q.customerId, p.organizationId],
    );
    if (!customer) throw new NotFoundException();
    const [spend] = await tx.query<{ net: string }>(
      "SELECT (COALESCE((SELECT sum(total) FROM retail.sales WHERE customer_id=$1),0)-COALESCE((SELECT sum(r.amount) FROM retail.refunds r JOIN retail.sales s ON s.id=r.sale_id WHERE s.customer_id=$1),0))::text AS net",
      [q.customerId],
    );
    const policy = await this.rules.policy(tx, p.organizationId);
    return {
      ...customer,
      ...(await this.rules.balance(tx, p.organizationId, q.customerId)),
      netSpend: spend?.net ?? "0",
      tiers: policy?.tiers ?? [],
      purchases: await tx.query(
        "SELECT id,receipt_number,total::text,tax::text,created_at FROM retail.sales WHERE customer_id=$1 AND branch_id=$2 ORDER BY created_at DESC LIMIT 100",
        [q.customerId, q.branchId],
      ),
      events: await tx.query(
        "SELECT id,kind,points::text,value::text,expires_at,created_at FROM commerce.points_events WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 100",
        [q.customerId],
      ),
    };
  }
  async report(p: IdentityContext, type: string, q: Q) {
    const tx = this.access.auth.store;
    await this.access.branch(tx, p, q.branchId, "finance.read");
    if (!q.from || !q.to || q.to < q.from)
      throw new BadRequestException("Explicit valid report dates required");
    const params = [p.organizationId, q.branchId, q.from, q.to];
    if (
      type === "trial-balance" ||
      type === "profit-loss" ||
      type === "balance-sheet"
    ) {
      const filter =
        type === "profit-loss"
          ? " AND a.category IN ('revenue','expense')"
          : type === "balance-sheet"
            ? " AND a.category IN ('asset','liability','equity')"
            : "";
      const rows = await tx.query(
        `SELECT a.id,a.code,a.name,a.category,COALESCE(sum(l.debit),0)::text AS debit,COALESCE(sum(l.credit),0)::text AS credit,COALESCE(sum(l.debit-l.credit),0)::text AS balance FROM finance.accounts a LEFT JOIN finance.lines l ON l.account_id=a.id AND EXISTS(SELECT 1 FROM finance.journals j WHERE j.id=l.journal_id AND j.state='posted' AND j.branch_id=$2 AND j.accounting_date<=$4::date ${type === "profit-loss" ? "AND j.accounting_date>=$3::date" : "AND $3::date IS NOT NULL"}) WHERE a.organization_id=$1 ${filter} GROUP BY a.id ORDER BY a.code LIMIT 2000`,
        params,
      );
      if (type === "balance-sheet") {
        const [result] = await tx.query(
          "SELECT 'Undistributed earnings' AS name,'equity' AS category,COALESCE(sum(l.credit-l.debit),0)::text AS credit,'0.0000' AS debit,COALESCE(sum(l.debit-l.credit),0)::text AS balance FROM finance.lines l JOIN finance.journals j ON j.id=l.journal_id JOIN finance.accounts a ON a.id=l.account_id WHERE j.organization_id=$1 AND j.branch_id=$2 AND j.state='posted' AND j.accounting_date<=$4::date AND a.category IN ('revenue','expense') AND $3::date IS NOT NULL",
          params,
        );
        if (result) rows.push(result);
      }
      return rows;
    }
    if (type === "cash-flow")
      return tx.query(
        "SELECT j.flow,COALESCE(sum(l.debit-l.credit),0)::text AS net_cash FROM finance.lines l JOIN finance.journals j ON j.id=l.journal_id JOIN finance.accounts a ON a.id=l.account_id WHERE j.organization_id=$1 AND j.branch_id=$2 AND j.state='posted' AND a.control='cash' AND j.accounting_date BETWEEN $3::date AND $4::date GROUP BY j.flow ORDER BY j.flow",
        params,
      );
    if (type === "reconciliation")
      return tx.query(
        "SELECT s.id AS supplier_id,s.name,COALESCE(ap.amount,0)::text AS subledger_balance,COALESCE(gl.amount,0)::text AS gl_balance,(COALESCE(ap.amount,0)-COALESCE(gl.amount,0))::text AS difference FROM procurement.suppliers s JOIN public.\"Branch\" br ON br.id=$2 LEFT JOIN LATERAL(SELECT sum(e.amount) AS amount FROM procurement.payables p JOIN procurement.ap_entries e ON e.payable_id=p.id WHERE p.supplier_id=s.id AND p.branch_id=$2 AND (e.created_at AT TIME ZONE br.timezone)::date<=$4::date) ap ON true LEFT JOIN LATERAL(SELECT sum(l.credit-l.debit) AS amount FROM finance.lines l JOIN finance.journals j ON j.id=l.journal_id JOIN finance.accounts a ON a.id=l.account_id WHERE j.state='posted' AND j.branch_id=$2 AND j.accounting_date<=$4::date AND l.supplier_id=s.id AND a.control='payable') gl ON true WHERE s.organization_id=$1 AND $3::date IS NOT NULL ORDER BY s.name LIMIT 1000",
        params,
      );
    if (type === "valuation-reconciliation")
      return tx.query(
        "SELECT COALESCE(stock.value,0)::text AS inventory_ledger_value,COALESCE(stock.unknown,0)::text AS unvalued_quantity,COALESCE(gl.value,0)::text AS gl_inventory,(COALESCE(stock.value,0)-COALESCE(gl.value,0))::text AS difference FROM public.\"Branch\" br LEFT JOIN LATERAL(SELECT sum(round(m.quantity*m.unit_cost,4)) AS value,sum(CASE WHEN m.unit_cost IS NULL THEN m.quantity ELSE 0 END) AS unknown FROM inventory.movements m WHERE m.branch_id=br.id AND (m.occurred_at AT TIME ZONE br.timezone)::date<=$4::date) stock ON true LEFT JOIN LATERAL(SELECT sum(l.debit-l.credit) AS value FROM finance.lines l JOIN finance.journals j ON j.id=l.journal_id JOIN finance.accounts a ON a.id=l.account_id WHERE j.branch_id=br.id AND j.state='posted' AND j.accounting_date<=$4::date AND a.control='inventory') gl ON true WHERE br.id=$2 AND br.\"organizationId\"=$1 AND $3::date IS NOT NULL",
        params,
      );
    if (type === "source-gaps")
      return tx.query(
        'SELECT e.id,e.kind,e.occurred_at FROM finance.expected_sources e JOIN finance.profiles p ON p.branch_id=e.branch_id AND p.enabled AND e.occurred_at>=p.starts_at JOIN public."Branch" b ON b.id=e.branch_id WHERE e.organization_id=$1 AND e.branch_id=$2 AND (e.occurred_at AT TIME ZONE b.timezone)::date BETWEEN $3::date AND $4::date AND NOT EXISTS(SELECT 1 FROM finance.sources f WHERE f.organization_id=e.organization_id AND f.kind=e.kind AND f.source_id=e.id) ORDER BY e.occurred_at LIMIT 1000',
        params,
      );
    if (type === "receivables")
      return tx.query(
        "SELECT c.id,c.member_code,c.name,COALESCE(sum(l.debit-l.credit),0)::text AS outstanding FROM retail.customers c JOIN finance.lines l ON l.customer_id=c.id JOIN finance.journals j ON j.id=l.journal_id JOIN finance.accounts a ON a.id=l.account_id WHERE j.organization_id=$1 AND j.branch_id=$2 AND j.state='posted' AND j.accounting_date<=$4::date AND $3::date IS NOT NULL AND a.control='receivable' GROUP BY c.id ORDER BY c.member_code LIMIT 1000",
        params,
      );
    throw new BadRequestException("Unknown financial report");
  }
}
