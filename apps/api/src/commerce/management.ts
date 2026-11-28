import {
  Inject,
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import {
  financeCommands as schemas,
  type FinanceCommand,
} from "@retail/validation";
import type { IdentityContext } from "../identity/types.js";
import { InventoryAccess } from "../inventory/access.js";
import { CommerceRules } from "./rules.js";
import { fixed } from "../common/decimal.js";
import { digest, canonical } from "../identity/crypto.js";
import { randomUUID } from "node:crypto";
@Injectable()
export class CommerceManagement {
  constructor(
    @Inject(InventoryAccess) readonly access: InventoryAccess,
    @Inject(CommerceRules) readonly rules: CommerceRules,
  ) {}
  async configure(
    p: IdentityContext,
    action: FinanceCommand,
    input: unknown,
    request: string,
  ) {
    switch (action) {
      case "tax": {
        const data = schemas.tax.parse(input);
        return this.access.command(
          p,
          data.sourceEvent,
          "commerce.tax",
          [data.branchId],
          "settings.manage",
          data,
          async (tx) => {
            const id = randomUUID();
            await tx.query(
              "INSERT INTO commerce.tax_rules(id,organization_id,branch_id,product_id,code,version,rate_bps,inclusive,starts_at,legal_reference) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
              [
                id,
                p.organizationId,
                data.branchId,
                data.productId,
                data.code,
                data.version,
                data.rateBps,
                data.inclusive,
                data.startsAt,
                data.legalReference,
              ],
            );
            await this.access.audit(
              tx,
              p,
              data.branchId,
              "commerce.tax.versioned",
              id,
              request,
              null,
              { payloadHash: digest(canonical(data)) },
            );
            return { id };
          },
        );
      }
      case "campaign": {
        const data = schemas.campaign.parse(input);
        return this.access.command(
          p,
          data.sourceEvent,
          "commerce.campaign",
          [data.branchId],
          "promotions.manage",
          data,
          async (tx) => {
            if (data.endsAt <= data.startsAt) throw new BadRequestException();
            const ids =
              data.definition.kind === "bundle"
                ? data.definition.items.map((i) => i.productId)
                : data.definition.products;
            if (new Set(ids).size !== ids.length)
              throw new BadRequestException("Duplicate campaign products");
            const products = await tx.query<{ id: string; unit: string }>(
              "SELECT id,unit FROM retail.products WHERE organization_id=$1 AND active AND id=ANY($2::uuid[])",
              [p.organizationId, ids],
            );
            if (
              products.length !== ids.length ||
              (["bogo", "bundle", "mix"].includes(data.definition.kind) &&
                products.some((p) => p.unit !== "each"))
            )
              throw new BadRequestException(
                "Conditional offers require active whole-unit products",
              );
            if (data.supersedesId) {
              const [old] = await tx.query(
                "SELECT id FROM commerce.campaigns WHERE id=$1 AND organization_id=$2 AND branch_id=$3 AND version<$4",
                [
                  data.supersedesId,
                  p.organizationId,
                  data.branchId,
                  data.version,
                ],
              );
              if (!old)
                throw new BadRequestException("Invalid campaign revision");
            }
            const id = randomUUID();
            await tx.query(
              "INSERT INTO commerce.campaigns(id,organization_id,branch_id,name,version,priority,stack_group,stackable,starts_at,ends_at,definition,supersedes_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
              [
                id,
                p.organizationId,
                data.branchId,
                data.name,
                data.version,
                data.priority,
                data.stackGroup,
                data.stackable,
                data.startsAt,
                data.endsAt,
                data.definition,
                data.supersedesId ?? null,
              ],
            );
            await this.access.audit(
              tx,
              p,
              data.branchId,
              "commerce.campaign.versioned",
              id,
              request,
              null,
              { payloadHash: digest(canonical(data)) },
            );
            return { id };
          },
        );
      }
      case "pricing-policy": {
        const data = schemas["pricing-policy"].parse(input);
        return this.access.command(
          p,
          data.sourceEvent,
          "commerce.pricing-policy",
          [data.branchId],
          "promotions.manage",
          data,
          async (tx) => {
            await tx.query(
              "INSERT INTO commerce.pricing_policies(branch_id,organization_id,max_auto_discount_bps,allow_coupon_stack) VALUES($1,$2,$3,$4) ON CONFLICT(branch_id) DO UPDATE SET max_auto_discount_bps=excluded.max_auto_discount_bps,allow_coupon_stack=excluded.allow_coupon_stack",
              [
                data.branchId,
                p.organizationId,
                data.maxAutoDiscountBps,
                data.allowCouponStack,
              ],
            );
            await this.access.audit(
              tx,
              p,
              data.branchId,
              "commerce.pricing-policy.configured",
              data.branchId,
              request,
              null,
              { payloadHash: digest(canonical(data)) },
            );
            return { id: data.branchId };
          },
        );
      }
      case "loyalty-policy": {
        const data = schemas["loyalty-policy"].parse(input);
        if (!p.globalPermissions.includes("loyalty.manage"))
          throw new ForbiddenException(
            "Organization loyalty authority required",
          );
        return this.access.command(
          p,
          data.sourceEvent,
          "commerce.loyalty-policy",
          [data.branchId],
          "loyalty.manage",
          data,
          async (tx) => {
            const grants = await this.access.auth.grants(
              tx,
              p.userId,
              p.organizationId,
            );
            if (
              !grants.some(
                (g) => g.branchId === null && g.permission === "loyalty.manage",
              )
            )
              throw new ForbiddenException();
            if (
              fixed(data.spendPerPoint) <= 0n ||
              fixed(data.redemptionValue) <= 0n ||
              fixed(data.redemptionValue) % 100n !== 0n ||
              !data.tiers.some((t) => fixed(t.minimumSpend) === 0n) ||
              new Set(data.tiers.map((t) => t.minimumSpend)).size !==
                data.tiers.length
            )
              throw new BadRequestException(
                "Positive conversion and unique tiers including a base tier required",
              );
            const id = randomUUID();
            await tx.query(
              "INSERT INTO commerce.loyalty_policies(id,organization_id,version,starts_at,spend_per_point,redemption_value,max_redemption_bps,expiry_days,retention_days,tiers) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
              [
                id,
                p.organizationId,
                data.version,
                data.startsAt,
                data.spendPerPoint,
                data.redemptionValue,
                data.maxRedemptionBps,
                data.expiryDays,
                data.retentionDays,
                JSON.stringify(data.tiers),
              ],
            );
            await this.access.audit(
              tx,
              p,
              data.branchId,
              "commerce.loyalty-policy.versioned",
              id,
              request,
              null,
              { payloadHash: digest(canonical(data)) },
            );
            return { id };
          },
        );
      }
      case "member": {
        const data = schemas.member.parse(input);
        return this.access.command(
          p,
          data.sourceEvent,
          "commerce.member",
          [data.branchId],
          "loyalty.manage",
          data,
          async (tx) => {
            const policy = await this.rules.policy(tx, p.organizationId);
            if (!policy)
              throw new ConflictException("Active loyalty policy required");
            await this.rules.lock(tx,p.organizationId,data.customerId);
            const [customer] = await tx.query<{ points: string }>(
              "SELECT points::text FROM retail.customers WHERE id=$1 AND organization_id=$2 AND active FOR UPDATE",
              [data.customerId, p.organizationId],
            );
            if (!customer) throw new NotFoundException();
            await this.rules.lock(tx, p.organizationId, data.customerId);
            const [member] = await tx.query<{ anonymized_at: Date | null }>(
              "SELECT anonymized_at FROM commerce.members WHERE customer_id=$1",
              [data.customerId],
            );
            if (member?.anonymized_at)
              throw new ForbiddenException(
                "Anonymized profiles cannot be re-enrolled",
              );
            if (!member && BigInt(customer.points) > 0n) {
              if (data.legacyPoints !== customer.points)
                throw new ConflictException(
                  "Explicit verified legacy opening points required",
                );
              const lots = await tx.query<{
                id: string;
                sale_id: string;
                remaining: string;
              }>(
                "SELECT id,sale_id,(points-reversed_points)::text AS remaining FROM retail.loyalty_ledger WHERE customer_id=$1 AND points>reversed_points ORDER BY id LIMIT 1001",
                [data.customerId],
              );
              if (
                lots.length > 1000 ||
                lots.reduce((n, l) => n + BigInt(l.remaining), 0n) !==
                  BigInt(customer.points)
              )
                throw new ConflictException(
                  "Reconcile bounded legacy ledger before enrollment",
                );
              for (const lot of lots)
                await tx.query(
                  "INSERT INTO commerce.points_events(organization_id,customer_id,sale_id,source_id,kind,points,policy_id,expires_at) VALUES($1,$2,$3,$4,'legacy',$5,$6,now()+$7*interval '1 day')",
                  [
                    p.organizationId,
                    data.customerId,
                    lot.sale_id,
                    lot.id,
                    lot.remaining,
                    policy.id,
                    policy.expiry_days,
                  ],
                );
            }
            await tx.query(
              "INSERT INTO commerce.members(customer_id,organization_id,consent,consent_reference,retention_until) VALUES($1,$2,$3,$4,now()+$5*interval '1 day') ON CONFLICT(customer_id) DO UPDATE SET consent=excluded.consent,consent_reference=excluded.consent_reference,retention_until=GREATEST(commerce.members.retention_until,excluded.retention_until)",
              [
                data.customerId,
                p.organizationId,
                data.consent,
                data.consentReference,
                policy.retention_days,
              ],
            );
            await this.access.audit(
              tx,
              p,
              data.branchId,
              "commerce.consent.recorded",
              data.customerId,
              request,
              null,
              { payloadHash: digest(canonical(data)) },
            );
            return { id: data.customerId };
          },
        );
      }
      case "loyalty-expire": {
        const data = schemas["loyalty-expire"].parse(input);
        return this.access.command(
          p,
          data.sourceEvent,
          "commerce.points.expire",
          [data.branchId],
          "loyalty.manage",
          data,
          async (tx) => {
            const [member] = await tx.query(
              "SELECT customer_id FROM commerce.members WHERE customer_id=$1 AND organization_id=$2",
              [data.customerId, p.organizationId],
            );
            if (!member) throw new NotFoundException();
            await this.rules.expire(tx, p, data.customerId);
            await this.access.audit(
              tx,
              p,
              data.branchId,
              "commerce.points.expired",
              data.customerId,
              request,
            );
            return {
              id: data.customerId,
              ...(await this.rules.balance(
                tx,
                p.organizationId,
                data.customerId,
              )),
            };
          },
        );
      }
      case "anonymize": {
        const data = schemas.anonymize.parse(input);
        return this.access.command(
          p,
          data.sourceEvent,
          "commerce.anonymize",
          [data.branchId],
          "loyalty.manage",
          data,
          async (tx) => {
            await this.rules.lock(tx, p.organizationId, data.customerId);
            const retained=await tx.query("SELECT l.customer_id FROM finance.lines l JOIN finance.journals j ON j.id=l.journal_id JOIN finance.accounts a ON a.id=l.account_id WHERE l.customer_id=$1 AND l.organization_id=$2 AND j.state='posted' AND a.control='receivable' GROUP BY l.customer_id HAVING sum(l.debit-l.credit)<>0",[data.customerId,p.organizationId]);
            if(retained.length)throw new ConflictException('Resolve outstanding financial obligations before anonymizing');
            const [member] = await tx.query(
              "UPDATE commerce.members SET consent=false,anonymized_at=now() WHERE customer_id=$1 AND organization_id=$2 AND retention_until<=now() AND anonymized_at IS NULL RETURNING customer_id",
              [data.customerId, p.organizationId],
            );
            if (!member)
              throw new ConflictException(
                "Retention deadline has not passed or profile already anonymized",
              );
            await tx.query(
              "UPDATE retail.customers SET name='Anonymized member',phone=NULL,member_code=$2,active=false WHERE id=$1",
              [data.customerId, "RETAINED-" + data.customerId],
            );
            await this.access.audit(
              tx,
              p,
              data.branchId,
              "commerce.profile.anonymized",
              data.customerId,
              request,
              null,
              { payloadHash: digest(canonical(data)) },
            );
            return { id: data.customerId };
          },
        );
      }
      default:
        throw new BadRequestException("Unsupported commerce command");
    }
  }
}
