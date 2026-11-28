import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import type { Sql } from "../identity/store.js";
import type { IdentityContext } from "../identity/types.js";
import type { ResolvedLine, PricedBasket } from "../pos/engine.js";
import { fixed, decimal, cents } from "../common/decimal.js";
import { campaignDiscounts, type Campaign } from "./campaigns.js";
import { randomUUID } from "node:crypto";
export interface LoyaltyPolicy extends Record<string, unknown> {
  id: string;
  spend_per_point: string;
  redemption_value: string;
  max_redemption_bps: number;
  expiry_days: number;
  retention_days: number;
  tiers: { name: string; minimumSpend: string; multiplier: number }[];
}
export interface LoyaltyQuote {
  points: string;
  amount: string;
  policyId: string;
}
@Injectable()
export class CommerceRules {
  async policy(tx: Sql, org: string) {
    const [policy] = await tx.query<LoyaltyPolicy>(
      "SELECT *,spend_per_point::text,redemption_value::text FROM commerce.loyalty_policies WHERE organization_id=$1 AND starts_at<=now() ORDER BY version DESC LIMIT 1",
      [org],
    );
    return policy;
  }
  async prices(
    tx: Sql,
    p: IdentityContext,
    branch: string,
    lines: ResolvedLine[],
    coupon: boolean,
  ) {
    const rules = await tx.query<Campaign>(
      "SELECT * FROM commerce.campaigns c WHERE c.organization_id=$1 AND c.branch_id=$2 AND c.starts_at<=now() AND c.ends_at>now() AND NOT EXISTS(SELECT 1 FROM commerce.campaigns n WHERE n.supersedes_id=c.id AND n.starts_at<=now()) ORDER BY priority DESC,id",
      [p.organizationId, branch],
    );
    const [pricing] = await tx.query<{
      max_auto_discount_bps: number;
      allow_coupon_stack: boolean;
    }>("SELECT * FROM commerce.pricing_policies WHERE branch_id=$1", [branch]);
    if (rules.length && !pricing)
      throw new ConflictException(
        "Configure campaign stacking/authorization policy",
      );
    if (coupon && rules.length && !pricing?.allow_coupon_stack)
      throw new BadRequestException(
        "Coupon stacking is disabled for this campaign policy",
      );
    const result = campaignDiscounts(lines, rules);
    for (const line of result) {
      const [tax] = await tx.query<{
        id: string;
        version: number;
        rate_bps: number;
        inclusive: boolean;
      }>(
        "SELECT id,version,rate_bps,inclusive FROM commerce.tax_rules WHERE organization_id=$1 AND branch_id=$2 AND (product_id=$3 OR product_id IS NULL) AND starts_at<=now() ORDER BY (product_id IS NOT NULL) DESC,starts_at DESC,version DESC LIMIT 1",
        [p.organizationId, branch, line.productId],
      );
      if (tax) {
        line.taxBps = tax.rate_bps;
        line.taxInclusive = tax.inclusive;
        Object.assign(line, { taxRuleId: tax.id, taxVersion: tax.version });
      }
    }
    return {
      lines: result,
      maxAutoBps: pricing?.max_auto_discount_bps ?? 10000,
    };
  }
  async lock(tx: Sql, org: string, customer: string) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      "points:" + org + ":" + customer,
    ]);
  }
  async expire(tx: Sql, p: IdentityContext, customer: string) {
    await this.lock(tx, p.organizationId, customer);
    const lots = await tx.query<{ id: string; remaining: string }>(
      "SELECT e.id,(e.points-COALESCE((SELECT sum(a.points) FROM commerce.point_allocations a WHERE a.lot_id=e.id),0))::text AS remaining FROM commerce.points_events e WHERE e.organization_id=$1 AND e.customer_id=$2 AND e.points>0 AND e.expires_at<=now() ORDER BY e.id",
      [p.organizationId, customer],
    );
    for (const lot of lots) {
      if (BigInt(lot.remaining) <= 0n) continue;
      const id = randomUUID();
      await tx.query(
        "INSERT INTO commerce.points_events(id,organization_id,customer_id,source_id,kind,points) VALUES($1,$2,$3,$4,'expire',$5)",
        [id, p.organizationId, customer, lot.id, "-" + lot.remaining],
      );
      await tx.query(
        "INSERT INTO commerce.point_allocations(organization_id,event_id,lot_id,points) VALUES($1,$2,$3,$4)",
        [p.organizationId, id, lot.id, lot.remaining],
      );
    }
    await this.project(tx, p.organizationId, customer);
  }
  async balance(tx: Sql, org: string, customer: string) {
    const [row] = await tx.query<{ balance: string; available: string }>(
      "SELECT COALESCE(sum(points),0)::text AS balance,COALESCE(sum(CASE WHEN points>0 AND (expires_at IS NULL OR expires_at>now()) THEN GREATEST(points-COALESCE((SELECT sum(points) FROM commerce.point_allocations a WHERE a.lot_id=e.id),0),0) ELSE 0 END),0)::text AS available FROM commerce.points_events e WHERE organization_id=$1 AND customer_id=$2",
      [org, customer],
    );
    const balance = BigInt(row?.balance ?? "0"),
      available = BigInt(row?.available ?? "0");
    return {
      balance: balance.toString(),
      available: (balance < available
        ? balance > 0n
          ? balance
          : 0n
        : available
      ).toString(),
    };
  }
  async project(tx: Sql, org: string, customer: string) {
    const points = await this.balance(tx, org, customer);
    await tx.query("UPDATE retail.customers SET points=$2 WHERE id=$1", [
      customer,
      points.available,
    ]);
    return points;
  }
  async member(tx: Sql, p: IdentityContext, customer: string) {
    const [member] = await tx.query<{ consent: boolean; valid: boolean }>(
      "SELECT consent,(retention_until>now() AND anonymized_at IS NULL) AS valid FROM commerce.members WHERE customer_id=$1 AND organization_id=$2",
      [customer, p.organizationId],
    );
    if (!member?.consent || !member.valid)
      throw new ForbiddenException(
        "Current consent and retention authorization required",
      );
  }
  async quoteRedemption(
    tx: Sql,
    p: IdentityContext,
    customer: string | null,
    points: string | undefined,
    net: string,
  ): Promise<LoyaltyQuote | undefined> {
    if (!points || points === "0") return;
    const policy = await this.policy(tx, p.organizationId);
    if (!policy || !customer)
      throw new BadRequestException("Active program and customer required");
    await this.member(tx, p, customer);
    await this.expire(tx, p, customer);
    const balance = await this.balance(tx, p.organizationId, customer),
      n = BigInt(points);
    if (n <= 0n || n > BigInt(balance.available))
      throw new ConflictException("Insufficient eligible points");
    const amount = cents(n * fixed(policy.redemption_value));
    if (
      amount <= 0n ||
      amount * 10000n > fixed(net) * BigInt(policy.max_redemption_bps)
    )
      throw new BadRequestException("Redemption exceeds configured limit");
    return {
      points: n.toString(),
      amount: decimal(amount),
      policyId: policy.id,
    };
  }
  async allocate(
    tx: Sql,
    p: IdentityContext,
    customer: string,
    event: string,
    points: bigint,
  ) {
    const lots = await tx.query<{ id: string; remaining: string }>(
      "SELECT e.id,(e.points-COALESCE((SELECT sum(points) FROM commerce.point_allocations WHERE lot_id=e.id),0))::text AS remaining FROM commerce.points_events e WHERE organization_id=$1 AND customer_id=$2 AND points>0 AND (expires_at IS NULL OR expires_at>now()) ORDER BY expires_at NULLS LAST,created_at,id",
      [p.organizationId, customer],
    );
    let remaining = points;
    for (const lot of lots) {
      const left = BigInt(lot.remaining);
      if (left <= 0n || remaining <= 0n) continue;
      const take = left < remaining ? left : remaining;
      await tx.query(
        "INSERT INTO commerce.point_allocations(organization_id,event_id,lot_id,points) VALUES($1,$2,$3,$4)",
        [p.organizationId, event, lot.id, take.toString()],
      );
      remaining -= take;
    }
    if (remaining)
      throw new ConflictException("Points were concurrently spent or expired");
  }
  async settle(
    tx: Sql,
    p: IdentityContext,
    customer: string,
    saleId: string,
    total: string,
    snapshot: PricedBasket,
  ) {
    await this.lock(tx,p.organizationId,customer);
    const policy = await this.policy(tx, p.organizationId);
    if (!policy) return false;
    const [member] = await tx.query<{ consent: boolean; valid: boolean }>(
      "SELECT consent,(retention_until>now() AND anonymized_at IS NULL) AS valid FROM commerce.members WHERE customer_id=$1 AND organization_id=$2",
      [customer, p.organizationId],
    );
    if (!member?.consent || !member.valid) {
      if (snapshot.loyaltyRedemption)
        throw new ForbiddenException("Current consent required");
      return true;
    }
    await this.expire(tx, p, customer);
    const reward = snapshot.loyaltyRedemption;
    if (reward) {
      if (reward.policyId !== policy.id)
        throw new ConflictException("Loyalty policy changed; requote");
      const available = await this.balance(tx, p.organizationId, customer);
      if (BigInt(reward.points) > BigInt(available.available))
        throw new ConflictException("Points no longer available");
      const id = randomUUID();
      await tx.query(
        "INSERT INTO commerce.points_events(id,organization_id,customer_id,sale_id,source_id,kind,points,value,policy_id) VALUES($1,$2,$3,$4,$4,'redeem',$5,$6,$7)",
        [
          id,
          p.organizationId,
          customer,
          saleId,
          "-" + reward.points,
          reward.amount,
          policy.id,
        ],
      );
      await this.allocate(tx, p, customer, id, BigInt(reward.points));
    }
    const [spend] = await tx.query<{ amount: string }>(
      "SELECT (COALESCE((SELECT sum(total) FROM retail.sales WHERE customer_id=$1),0)-COALESCE((SELECT sum(r.amount) FROM retail.refunds r JOIN retail.sales s ON s.id=r.sale_id WHERE s.customer_id=$1),0))::text AS amount",
      [customer],
    );
    const tier = [...policy.tiers]
        .sort((a, b) =>
          fixed(a.minimumSpend) < fixed(b.minimumSpend) ? 1 : -1,
        )
        .find((t) => fixed(t.minimumSpend) <= fixed(spend?.amount ?? "0")),
      earned =
        (fixed(total) / fixed(policy.spend_per_point)) *
        BigInt(tier?.multiplier ?? 1);
    if (earned > 0n)
      await tx.query(
        "INSERT INTO commerce.points_events(organization_id,customer_id,sale_id,source_id,kind,points,policy_id,expires_at) VALUES($1,$2,$3,$3,'earn',$4,$5,now()+$6*interval '1 day')",
        [
          p.organizationId,
          customer,
          saleId,
          earned.toString(),
          policy.id,
          policy.expiry_days,
        ],
      );
    await this.project(tx, p.organizationId, customer);
    return true;
  }
  async legacyRefund(
    tx: Sql,
    p: IdentityContext,
    customer: string,
    sale: string,
    refund: string,
  ) {
    const [lot] = await tx.query<{
      id: string;
      points: string;
      policy_id: string;
    }>(
      "SELECT id,points::text,policy_id FROM commerce.points_events WHERE sale_id=$1 AND customer_id=$2 AND kind='legacy'",
      [sale, customer],
    );
    if (!lot) return false;
    await this.expire(tx, p, customer);
    const [legacy] = await tx.query<{
      points: string;
      reversed_points: string;
    }>(
      "SELECT points::text,reversed_points::text FROM retail.loyalty_ledger WHERE sale_id=$1",
      [sale],
    );
    const [expired] = await tx.query<{ points: string }>(
      "SELECT COALESCE(sum(a.points),0)::text AS points FROM commerce.point_allocations a JOIN commerce.points_events e ON e.id=a.event_id WHERE a.lot_id=$1 AND e.kind='expire'",
      [lot.id],
    );
    const [previous] = await tx.query<{ points: string }>(
      "SELECT COALESCE(-sum(points),0)::text AS points FROM commerce.points_events WHERE sale_id=$1 AND kind='refund_earn'",
      [sale],
    );
    const target =
        BigInt(legacy!.reversed_points) -
        (BigInt(legacy!.points) - BigInt(lot.points)) -
        BigInt(expired?.points ?? "0"),
      delta =
        target > BigInt(previous?.points ?? "0")
          ? target - BigInt(previous?.points ?? "0")
          : 0n;
    if (delta > 0n) {
      const id = randomUUID();
      await tx.query(
        "INSERT INTO commerce.points_events(id,organization_id,customer_id,sale_id,source_id,kind,points,policy_id) VALUES($1,$2,$3,$4,$5,'refund_earn',$6,$7)",
        [
          id,
          p.organizationId,
          customer,
          sale,
          refund,
          (-delta).toString(),
          lot.policy_id,
        ],
      );
      const [remaining] = await tx.query<{ points: string }>(
        "SELECT (points-COALESCE((SELECT sum(points) FROM commerce.point_allocations WHERE lot_id=e.id),0))::text AS points FROM commerce.points_events e WHERE id=$1",
        [lot.id],
      );
      const take =
        BigInt(remaining!.points) < delta ? BigInt(remaining!.points) : delta;
      if (take > 0n)
        await tx.query(
          "INSERT INTO commerce.point_allocations(organization_id,event_id,lot_id,points) VALUES($1,$2,$3,$4)",
          [p.organizationId, id, lot.id, take.toString()],
        );
    }
    await this.project(tx, p.organizationId, customer);
    return true;
  }
  async refund(tx: Sql, p: IdentityContext, sale: string, refund: string) {
    const [original] = await tx.query<{
      customer_id: string;
      total: string;
      refunded: string;
    }>(
      "SELECT customer_id,total::text,(SELECT COALESCE(sum(amount),0)::text FROM retail.refunds WHERE sale_id=s.id) AS refunded FROM retail.sales s WHERE s.id=$1",
      [sale],
    );
    if (!original?.customer_id) return false;
    await this.lock(tx,p.organizationId,original.customer_id);
    const events = await tx.query<{
      id: string;
      points: string;
      kind: string;
      policy_id: string;
      expires_at: Date | null;
      value: string;
    }>(
      "SELECT id,points::text,kind,policy_id,expires_at,value::text FROM commerce.points_events WHERE sale_id=$1 AND kind IN ('earn','redeem')",
      [sale],
    );
    if (!events.length) return false;
    await this.expire(tx, p, original.customer_id);
    const earned = events.find((e) => e.kind === "earn"),
      redeemed = events.find((e) => e.kind === "redeem");
    const [previous] = await tx.query<{ earned: string; restored: string }>(
      "SELECT COALESCE(sum(earned_reversed),0)::text AS earned,COALESCE(sum(redeemed_restored),0)::text AS restored FROM commerce.refund_points WHERE sale_id=$1",
      [sale],
    );
    const [expired] = await tx.query<{ points: string }>(
      "SELECT COALESCE(sum(a.points),0)::text AS points FROM commerce.point_allocations a JOIN commerce.points_events e ON e.id=a.event_id WHERE a.lot_id=$1 AND e.kind='expire'",
      [earned?.id ?? null],
    );
    const cumulative = earned
      ? (BigInt(earned.points) * fixed(original.refunded)) /
          fixed(original.total) -
        BigInt(expired?.points ?? "0")
      : 0n;
    const target = cumulative > 0n ? cumulative : 0n;
    const earnedDelta =
        target > BigInt(previous?.earned ?? "0")
          ? target - BigInt(previous?.earned ?? "0")
          : 0n,
      restoreDelta =
        (redeemed
          ? (-BigInt(redeemed.points) * fixed(original.refunded)) /
            fixed(original.total)
          : 0n) - BigInt(previous?.restored ?? "0");
    if (earnedDelta > 0n) {
      const id = randomUUID();
      await tx.query(
        "INSERT INTO commerce.points_events(id,organization_id,customer_id,sale_id,source_id,kind,points,policy_id) VALUES($1,$2,$3,$4,$5,'refund_earn',$6,$7)",
        [
          id,
          p.organizationId,
          original.customer_id,
          sale,
          refund,
          (-earnedDelta).toString(),
          earned!.policy_id,
        ],
      );
      const [left] = await tx.query<{ remaining: string }>(
        "SELECT (points-COALESCE((SELECT sum(points) FROM commerce.point_allocations WHERE lot_id=e.id),0))::text AS remaining FROM commerce.points_events e WHERE id=$1",
        [earned!.id],
      );
      const take =
        BigInt(left?.remaining ?? "0") < earnedDelta
          ? BigInt(left?.remaining ?? "0")
          : earnedDelta;
      if (take > 0n)
        await tx.query(
          "INSERT INTO commerce.point_allocations(organization_id,event_id,lot_id,points) VALUES($1,$2,$3,$4)",
          [p.organizationId, id, earned!.id, take.toString()],
        );
    }
    if (restoreDelta > 0n) {
      const lots = await tx.query<{
        lot_id: string;
        expires_at: Date | null;
        remaining: string;
      }>(
        "SELECT a.lot_id,e.expires_at,(a.points-COALESCE((SELECT sum(r.points) FROM commerce.restored_lots r JOIN commerce.points_events x ON x.id=r.event_id WHERE r.original_lot=a.lot_id AND x.sale_id=$2),0))::text AS remaining FROM commerce.point_allocations a JOIN commerce.points_events e ON e.id=a.lot_id WHERE a.event_id=$1 ORDER BY e.expires_at NULLS LAST,e.id",
        [redeemed!.id, sale],
      );
      let remain = restoreDelta;
      for (const lot of lots) {
        if (remain <= 0n) break;
        const available = BigInt(lot.remaining),
          take = available < remain ? available : remain;
        if (take <= 0n) continue;
        const id = randomUUID();
        await tx.query(
          "INSERT INTO commerce.points_events(id,organization_id,customer_id,sale_id,source_id,kind,points,policy_id,expires_at) VALUES($1,$2,$3,$4,$1,'refund_redeem',$5,$6,$7)",
          [
            id,
            p.organizationId,
            original.customer_id,
            sale,
            take.toString(),
            redeemed!.policy_id,
            lot.expires_at,
          ],
        );
        await tx.query(
          "INSERT INTO commerce.restored_lots(refund_id,original_lot,event_id,points) VALUES($1,$2,$3,$4)",
          [refund, lot.lot_id, id, take.toString()],
        );
        remain -= take;
      }
      if (remain)
        throw new ConflictException(
          "Redemption restoration exceeds original allocations",
        );
      await this.expire(tx, p, original.customer_id);
    }
    await tx.query(
      "INSERT INTO commerce.refund_points(refund_id,organization_id,sale_id,earned_reversed,redeemed_restored) VALUES($1,$2,$3,$4,$5)",
      [
        refund,
        p.organizationId,
        sale,
        earnedDelta.toString(),
        restoreDelta.toString(),
      ],
    );
    await this.project(tx, p.organizationId, original.customer_id);
    return true;
  }
}
