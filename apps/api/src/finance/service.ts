import {
  Inject,
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import {
  financeCommands as schemas,
  accountRoles,
  type z,
} from "@retail/validation";
import { InventoryAccess } from "../inventory/access.js";
import type { IdentityContext } from "../identity/types.js";
import { effectiveGrants, canAccessBranch } from "../identity/types.js";
import type { Sql } from "../identity/store.js";
import { fixed, decimal } from "../common/decimal.js";
import { digest, canonical } from "../identity/crypto.js";
export interface Journal extends Record<string, unknown> {
  id: string;
  branch_id: string;
  period_id: string;
  state: string;
  created_by: string;
  source_kind: string;
  source_id: string;
  source_ref: string;
  source_hash: string;
  description: string;
  flow: string;
}
@Injectable()
export class FinanceService {
  constructor(@Inject(InventoryAccess) readonly access: InventoryAccess) {}
  lock(tx: Sql, p: IdentityContext, branch: string) {
    return tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      "finance:" + p.organizationId + ":" + branch,
    ]);
  }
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
  async audit(
    tx: Sql,
    p: IdentityContext,
    branch: string,
    action: string,
    id: string,
    request: string,
    payload: unknown,
  ) {
    await this.access.audit(
      tx,
      p,
      branch,
      "finance." + action,
      id,
      request,
      null,
      { payloadHash: digest(canonical(payload)) },
    );
  }
  account(
    p: IdentityContext,
    input: z.infer<typeof schemas.account>,
    request: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "finance.account",
      [input.branchId],
      "settings.manage",
      input,
      async (tx) => {
        await this.global(tx, p, "settings.manage");
        const id = randomUUID();
        await tx.query(
          "INSERT INTO finance.accounts(id,organization_id,code,name,category,control) VALUES($1,$2,$3,$4,$5,$6)",
          [
            id,
            p.organizationId,
            input.code,
            input.name,
            input.category,
            input.control,
          ],
        );
        await this.audit(
          tx,
          p,
          input.branchId,
          "account.created",
          id,
          request,
          input,
        );
        return { id };
      },
    );
  }
  period(
    p: IdentityContext,
    input: z.infer<typeof schemas.period>,
    request: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "finance.period",
      [input.branchId],
      "finance.periods.manage",
      input,
      async (tx) => {
        await this.lock(tx, p, input.branchId);
        if (input.endsOn < input.startsOn) throw new BadRequestException();
        const overlap = await tx.query(
          "SELECT id FROM finance.periods WHERE branch_id=$1 AND starts_on<=$2 AND ends_on>=$3",
          [input.branchId, input.endsOn, input.startsOn],
        );
        if (overlap.length)
          throw new ConflictException("Fiscal periods cannot overlap");
        const id = randomUUID();
        await tx.query(
          "INSERT INTO finance.periods(id,organization_id,branch_id,name,starts_on,ends_on) VALUES($1,$2,$3,$4,$5,$6)",
          [
            id,
            p.organizationId,
            input.branchId,
            input.name,
            input.startsOn,
            input.endsOn,
          ],
        );
        await this.audit(
          tx,
          p,
          input.branchId,
          "period.created",
          id,
          request,
          input,
        );
        return { id };
      },
    );
  }
  profile(
    p: IdentityContext,
    input: z.infer<typeof schemas.profile>,
    request: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "finance.profile",
      [input.branchId],
      "settings.manage",
      input,
      async (tx) => {
        await this.global(tx, p, "settings.manage");
        await this.lock(tx, p, input.branchId);
        if (
          new Set(input.mappings.map((m) => m.role)).size !==
          accountRoles.length
        )
          throw new BadRequestException(
            "All accounting roles must be mapped explicitly",
          );
        const expected: Record<string, string> = {
          cash: "asset",
          cash_clearing: "asset",
          card: "asset",
          qr: "asset",
          revenue: "revenue",
          output_tax: "liability",
          input_tax: "asset",
          inventory: "asset",
          cogs: "expense",
          grni: "liability",
          payable: "liability",
          supplier_settlement: "asset",
          variance: "expense",
          transfer_clearing: "asset",
        };
        for (const m of input.mappings) {
          const [account] = await tx.query<{
            category: string;
            control: string;
          }>(
            "SELECT category,control FROM finance.accounts WHERE id=$1 AND organization_id=$2 AND active",
            [m.accountId, p.organizationId],
          );
          if (
            !account ||
            account.category !== expected[m.role] ||
            (["cash", "cash_clearing", "supplier_settlement"].includes(
              m.role,
            ) &&
              account.control !== "cash") ||
            (m.role === "payable" && account.control !== "payable") ||
            (m.role === "inventory" && account.control !== "inventory")
          )
            throw new BadRequestException("Account mapping type mismatch");
          await tx.query(
            "INSERT INTO finance.mappings(organization_id,branch_id,role,account_id) VALUES($1,$2,$3,$4) ON CONFLICT(branch_id,role) DO UPDATE SET account_id=excluded.account_id",
            [p.organizationId, input.branchId, m.role, m.accountId],
          );
        }
        if (input.enabled) {
          const missing = await tx.query(
            "SELECT e.id FROM finance.expected_sources e WHERE e.organization_id=$1 AND e.branch_id=$2 AND e.occurred_at>=$3 AND NOT EXISTS(SELECT 1 FROM finance.sources f WHERE f.organization_id=e.organization_id AND f.kind=e.kind AND f.source_id=e.id) LIMIT 1",
            [p.organizationId, input.branchId, input.startsAt],
          );
          if (missing.length)
            throw new ConflictException(
              "Use a cutover after existing events and post reviewed opening balances",
            );
        }
        const [old] = await tx.query<{ starts_at: Date; enabled: boolean }>(
          "SELECT starts_at,enabled FROM finance.profiles WHERE branch_id=$1",
          [input.branchId],
        );
        if (
          old?.enabled &&
          (old.starts_at.toISOString() !==
            new Date(input.startsAt).toISOString() ||
            !input.enabled)
        )
          throw new ConflictException(
            "An activated accounting cutover cannot be silently disabled or moved",
          );
        await tx.query(
          "INSERT INTO finance.profiles(branch_id,organization_id,enabled,starts_at) VALUES($1,$2,$3,$4) ON CONFLICT(branch_id) DO UPDATE SET enabled=excluded.enabled,starts_at=excluded.starts_at",
          [input.branchId, p.organizationId, input.enabled, input.startsAt],
        );
        await this.audit(
          tx,
          p,
          input.branchId,
          "profile.configured",
          input.branchId,
          request,
          input,
        );
        return { id: input.branchId };
      },
    );
  }
  async get(
    p: IdentityContext,
    id: string,
    tx: Sql = this.access.auth.store,
    lock = false,
  ) {
    const [journal] = await tx.query<Journal>(
      "SELECT * FROM finance.journals WHERE id=$1 AND organization_id=$2" +
        (lock ? " FOR UPDATE" : ""),
      [id, p.organizationId],
    );
    if (!journal) throw new NotFoundException();
    await this.access.branch(tx, p, journal.branch_id, "finance.read");
    return journal;
  }
  async periodFor(tx: Sql, p: IdentityContext, branch: string, date: string) {
    const [period] = await tx.query<{ id: string }>(
      "SELECT id FROM finance.periods WHERE branch_id=$1 AND organization_id=$2 AND $3::date BETWEEN starts_on AND ends_on AND state='open'",
      [branch, p.organizationId, date],
    );
    if (!period) throw new ConflictException("Open fiscal period required");
    return period.id;
  }
  async validateLines(
    tx: Sql,
    p: IdentityContext,
    branch: string,
    lines: {
      accountId: string;
      debit: string;
      credit: string;
      customerId?: string | undefined;
      supplierId?: string | undefined;
    }[],
    checkLimit = false,
  ) {
    let debit = 0n,
      credit = 0n;
    const arTotals = new Map<string, bigint>();
    for (const line of lines) {
      const d = fixed(line.debit),
        c = fixed(line.credit);
      if ((d === 0n) === (c === 0n))
        throw new BadRequestException(
          "Each line must have exactly one positive side",
        );
      debit += d;
      credit += c;
      const [account] = await tx.query<{ control: string }>(
        "SELECT control FROM finance.accounts WHERE id=$1 AND organization_id=$2 AND active",
        [line.accountId, p.organizationId],
      );
      if (!account) throw new BadRequestException("Active account required");
      if (account.control === "receivable") {
        const grants = await this.access.auth.grants(
          tx,
          p.userId,
          p.organizationId,
        );
        if (
          !canAccessBranch(
            {
              ...p,
              permissions: effectiveGrants(grants, p.branchId),
              globalPermissions: effectiveGrants(grants, null),
            },
            "finance.ar.manage",
            branch,
          ) ||
          !canAccessBranch(p, "finance.ar.manage", branch) ||
          !line.customerId
        )
          throw new ForbiddenException("Authorized AR customer required");
        const [limit] = await tx.query<{
          credit_limit: string;
          active: boolean;
        }>(
          "SELECT credit_limit::text,active FROM finance.credit_limits WHERE branch_id=$1 AND customer_id=$2 FOR UPDATE",
          [branch, line.customerId],
        );
        if (!limit?.active)
          throw new ForbiddenException("Customer credit is not authorized");
        arTotals.set(
          line.customerId,
          (arTotals.get(line.customerId) ?? 0n) + d - c,
        );

      }
      if (account.control === "payable" && !line.supplierId)
        throw new BadRequestException("Supplier dimension required");
    }
    if(checkLimit)for(const [customer,delta] of arTotals){const [limit]=await tx.query<{credit_limit:string}>('SELECT credit_limit::text FROM finance.credit_limits WHERE branch_id=$1 AND customer_id=$2',[branch,customer]);const [balance]=await tx.query<{amount:string}>('SELECT COALESCE(sum(l.debit-l.credit),0)::text AS amount FROM finance.lines l JOIN finance.journals j ON j.id=l.journal_id JOIN finance.accounts a ON a.id=l.account_id WHERE j.state=\'posted\' AND j.branch_id=$1 AND l.customer_id=$2 AND a.control=\'receivable\'',[branch,customer]);const value=balance?.amount??'0',signed=value.startsWith('-')?-fixed(value.slice(1)):fixed(value);if(!limit||signed+delta>fixed(limit.credit_limit))throw new ConflictException('Customer credit limit exceeded');}
    if (debit !== credit || debit <= 0n)
      throw new BadRequestException("Journal debits and credits must balance");
    return decimal(debit);
  }
  journal(
    p: IdentityContext,
    input: z.infer<typeof schemas.journal>,
    request: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "finance.journal",
      [input.branchId],
      "finance.post",
      input,
      async (tx) => {
        await this.lock(tx, p, input.branchId);
        await this.validateLines(tx, p, input.branchId, input.lines);
        const period = await this.periodFor(tx, p, input.branchId, input.date),
          id = randomUUID();
        await tx.query(
          "INSERT INTO finance.journals(id,organization_id,branch_id,period_id,accounting_date,source_kind,source_id,source_ref,source_hash,description,created_by,flow) VALUES($1,$2,$3,$4,$5,'manual',$1,$6,$7,$8,$9,$10)",
          [
            id,
            p.organizationId,
            input.branchId,
            period,
            input.date,
            input.sourceRef,
            digest(canonical(input)),
            input.description,
            p.userId,
            input.flow,
          ],
        );
        for (const l of input.lines)
          await tx.query(
            "INSERT INTO finance.lines(organization_id,journal_id,account_id,debit,credit,customer_id,supplier_id) VALUES($1,$2,$3,$4,$5,$6,$7)",
            [
              p.organizationId,
              id,
              l.accountId,
              l.debit,
              l.credit,
              l.customerId ?? null,
              l.supplierId ?? null,
            ],
          );
        await this.audit(
          tx,
          p,
          input.branchId,
          "journal.created",
          id,
          request,
          input,
        );
        return { id, state: "draft" };
      },
    );
  }
  async post(
    p: IdentityContext,
    id: string,
    input: z.infer<(typeof schemas)["journal-post"]>,
    request: string,
  ) {
    const doc = await this.get(p, id);
    return this.access.command(
      p,
      input.sourceEvent,
      "finance.post",
      [doc.branch_id],
      "finance.post",
      { id, ...input },
      async (tx) => {
        await this.lock(tx, p, doc.branch_id);
        const current = await this.get(p, id, tx, true);
        if (
          input.branchId !== current.branch_id ||
          current.state !== "draft" ||
          current.created_by === p.userId
        )
          throw new ForbiddenException(
            "A different finance poster is required",
          );
        const lines = await tx.query<{
          accountId: string;
          debit: string;
          credit: string;
          customerId: string | undefined;
          supplierId: string | undefined;
        }>(
          'SELECT account_id AS "accountId",debit::text,credit::text,customer_id AS "customerId",supplier_id AS "supplierId" FROM finance.lines WHERE journal_id=$1',
          [id],
        );
        await this.validateLines(tx, p, current.branch_id, lines, true);
        await tx.query(
          "UPDATE finance.journals SET state='posted',posted_at=now(),posted_by=$2 WHERE id=$1",
          [id, p.userId],
        );
        await this.audit(
          tx,
          p,
          current.branch_id,
          "journal.posted",
          id,
          request,
          { sourceHash: current.source_hash },
        );
        return { id, state: "posted" };
      },
    );
  }
  async cancel(
    p: IdentityContext,
    id: string,
    input: z.infer<(typeof schemas)["journal-cancel"]>,
    request: string,
  ) {
    const doc = await this.get(p, id);
    return this.access.command(
      p,
      input.sourceEvent,
      "finance.cancel",
      [doc.branch_id],
      "finance.post",
      { id, ...input },
      async (tx) => {
        const current = await this.get(p, id, tx, true);
        if (current.state !== "draft" || input.branchId !== current.branch_id)
          throw new ConflictException();
        await tx.query(
          "UPDATE finance.journals SET state='canceled' WHERE id=$1",
          [id],
        );
        await this.audit(
          tx,
          p,
          doc.branch_id,
          "journal.canceled",
          id,
          request,
          input,
        );
        return { id, state: "canceled" };
      },
    );
  }
  async reverse(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof schemas.reverse>,
    request: string,
  ) {
    const doc = await this.get(p, id);
    return this.access.command(
      p,
      input.sourceEvent,
      "finance.reverse",
      [doc.branch_id],
      "finance.post",
      { id, ...input },
      async (tx) => {
        await this.lock(tx, p, doc.branch_id);
        const original = await this.get(p, id, tx, true);
        if (
          original.state !== "posted" ||
          input.branchId !== original.branch_id
        )
          throw new ConflictException("Posted original required");
        const period = await this.periodFor(tx, p, doc.branch_id, input.date),
          reversal = randomUUID();
        await tx.query(
          "INSERT INTO finance.journals(id,organization_id,branch_id,period_id,accounting_date,source_kind,source_id,source_ref,source_hash,description,created_by,flow,reversal_of) VALUES($1,$2,$3,$4,$5,'reversal',$6,$7,$8,$9,$10,$11,$6)",
          [
            reversal,
            p.organizationId,
            doc.branch_id,
            period,
            input.date,
            id,
            original.source_ref,
            digest(canonical(input)),
            input.reason,
            p.userId,
            original.flow,
          ],
        );
        await tx.query(
          "INSERT INTO finance.lines(organization_id,journal_id,account_id,debit,credit,customer_id,supplier_id) SELECT organization_id,$2,account_id,credit,debit,customer_id,supplier_id FROM finance.lines WHERE journal_id=$1",
          [id, reversal],
        );
        await this.audit(
          tx,
          p,
          doc.branch_id,
          "journal.reversal.prepared",
          reversal,
          request,
          input,
        );
        return { id: reversal, state: "draft" };
      },
    );
  }
  periodAction(
    p: IdentityContext,
    id: string,
    action: "close" | "reopen" | "decide",
    input: {
      branchId: string;
      sourceEvent: string;
      reason: string;
      approved?: boolean;
    },
    request: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "finance.period." + action,
      [input.branchId],
      "finance.periods.manage",
      { id, ...input },
      async (tx) => {
        await this.lock(tx, p, input.branchId);
        if (action === "decide") {
          const [decision] = await tx.query<{
            period_id: string;
            requester_id: string;
            state: string;
          }>(
            "SELECT a.* FROM finance.period_actions a JOIN finance.periods p ON p.id=a.period_id WHERE a.id=$1 AND a.organization_id=$2 AND p.branch_id=$3 FOR UPDATE OF a",
            [id, p.organizationId, input.branchId],
          );
          if (
            !decision ||
            decision.state !== "pending" ||
            decision.requester_id === p.userId
          )
            throw new ForbiddenException(
              "Independent pending reopen approval required",
            );
          await tx.query(
            "UPDATE finance.period_actions SET state=$2,approver_id=$3 WHERE id=$1",
            [id, input.approved ? "approved" : "rejected", p.userId],
          );
          if (input.approved)
            await tx.query(
              "UPDATE finance.periods SET state='open' WHERE id=$1",
              [decision.period_id],
            );
          await this.audit(
            tx,
            p,
            input.branchId,
            "period.reopen.decided",
            id,
            request,
            input,
          );
          return { id, state: input.approved ? "approved" : "rejected" };
        }
        const [period] = await tx.query<{ state: string }>(
          "SELECT state FROM finance.periods WHERE id=$1 AND organization_id=$2 AND branch_id=$3 FOR UPDATE",
          [id, p.organizationId, input.branchId],
        );
        if (
          !period ||
          period.state !== (action === "close" ? "open" : "closed")
        )
          throw new ConflictException();
        const requestId = randomUUID();
        if (action === "close") {
          const gaps = await tx.query(
            'SELECT e.id FROM finance.expected_sources e JOIN finance.profiles p ON p.branch_id=e.branch_id AND p.enabled AND e.occurred_at>=p.starts_at JOIN public."Branch" b ON b.id=e.branch_id JOIN finance.periods f ON f.id=$1 WHERE e.branch_id=$2 AND (e.occurred_at AT TIME ZONE b.timezone)::date BETWEEN f.starts_on AND f.ends_on AND NOT EXISTS(SELECT 1 FROM finance.sources s WHERE s.organization_id=e.organization_id AND s.kind=e.kind AND s.source_id=e.id) LIMIT 1',
            [id, input.branchId],
          );
          if (gaps.length)
            throw new ConflictException("Unposted source events block closing");
          const drafts = await tx.query(
            "SELECT id FROM finance.journals WHERE period_id=$1 AND state='draft' LIMIT 1",
            [id],
          );
          if (drafts.length)
            throw new ConflictException(
              "Resolve draft journals before closing",
            );
          await tx.query(
            "UPDATE finance.periods SET state='closed' WHERE id=$1",
            [id],
          );
        }
        await tx.query(
          "INSERT INTO finance.period_actions(id,organization_id,period_id,kind,requester_id,reason,state) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            requestId,
            p.organizationId,
            id,
            action,
            p.userId,
            input.reason,
            action === "close" ? "approved" : "pending",
          ],
        );
        await this.audit(
          tx,
          p,
          input.branchId,
          "period." + action,
          id,
          request,
          input,
        );
        return {
          id: requestId,
          state: action === "close" ? "closed" : "pending",
        };
      },
    );
  }
  credit(
    p: IdentityContext,
    input: z.infer<(typeof schemas)["credit-limit"]>,
    request: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "finance.credit",
      [input.branchId],
      "finance.ar.manage",
      input,
      async (tx) => {
        await tx.query(
          "INSERT INTO finance.credit_limits(organization_id,branch_id,customer_id,credit_limit,active) VALUES($1,$2,$3,$4,$5) ON CONFLICT(branch_id,customer_id) DO UPDATE SET credit_limit=excluded.credit_limit,active=excluded.active",
          [
            p.organizationId,
            input.branchId,
            input.customerId,
            input.limit,
            input.active,
          ],
        );
        await this.audit(
          tx,
          p,
          input.branchId,
          "credit.configured",
          input.customerId,
          request,
          input,
        );
        return { id: input.customerId };
      },
    );
  }
}
