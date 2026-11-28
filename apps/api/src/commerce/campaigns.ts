import { campaignDefinition, type z } from "@retail/validation";
import { fixed, decimal, cents, rounded } from "../common/decimal.js";
import type { ResolvedLine } from "../pos/engine.js";
export interface Campaign extends Record<string, unknown> {
  id: string;
  priority: number;
  stack_group: string;
  stackable: boolean;
  definition: z.infer<typeof campaignDefinition>;
}
export function campaignDiscounts(
  lines: ResolvedLine[],
  campaigns: Campaign[],
) {
  const bases = lines.map((l) =>
      cents(rounded(fixed(l.price) * fixed(l.quantity, 3), 1000n)),
    ),
    used = new Set<string>(),
    seen = new Set<string>(),
    allocations = bases.map(() => 0n),
    applied: string[][] = lines.map(() => []);
  const distribute = (discount: bigint, weights: bigint[]) => {
    const total = weights.reduce((a, b) => a + b, 0n),
      out = weights.map(() => 0n);
    if (!total || !discount) return out;
    discount = discount > total ? total : discount;
    let remain = discount;
    const last = weights.findLastIndex((v) => v > 0n);
    weights.forEach((weight, i) => {
      out[i] =
        i === last ? remain : ((discount * weight) / total / 100n) * 100n;
      remain -= out[i]!;
    });
    return out;
  };
  for (const campaign of [...campaigns].sort(
    (a, b) => b.priority - a.priority || a.id.localeCompare(b.id),
  )) {
    const rule = campaignDefinition.parse(campaign.definition),
      weights = lines.map((line, i) => {
        const eligible =
          rule.kind === "bundle"
            ? rule.items.some((p) => p.productId === line.productId)
            : rule.products.includes(line.productId);
        return eligible &&
          !used.has(i + ":" + campaign.stack_group) &&
          (campaign.stackable || !seen.has(i + ":" + campaign.stack_group))
          ? bases[i]! - allocations[i]!
          : 0n;
      });
    let discounts = weights.map(() => 0n);
    if (rule.kind === "percent")
      discounts = weights.map((w) =>
        cents(rounded(w * BigInt(rule.bps), 10000n)),
      );
    else if (rule.kind === "fixed")
      discounts = distribute(cents(fixed(rule.amount)), weights);
    else if (rule.kind === "quantity") {
      const count = lines.reduce(
        (n, l, i) => n + (weights[i]! > 0n ? fixed(l.quantity, 3) : 0n),
        0n,
      );
      if (count >= BigInt(rule.minimum) * 1000n)
        discounts = weights.map((w) =>
          cents(rounded(w * BigInt(rule.bps), 10000n)),
        );
    } else if (rule.kind === "bogo") {
      discounts = weights.map((w, i) => {
        const line = lines[i]!;
        if (!w || line.unit !== "each") return 0n;
        const quantity = fixed(line.quantity, 3) / 1000n,
          free = (quantity / BigInt(rule.buy + rule.free)) * BigInt(rule.free);
        return cents(rounded(w * free, quantity || 1n));
      });
    } else if (rule.kind === "mix") {
      const eligible = lines
        .map((l, i) => ({ l, i, w: weights[i]! }))
        .filter((v) => v.w > 0n);
      if (eligible.every((v) => v.l.unit === "each")) {
        const count = eligible.reduce(
            (n, v) => n + fixed(v.l.quantity, 3) / 1000n,
            0n,
          ),
          groups = count / BigInt(rule.quantity),
          qualifying = groups * BigInt(rule.quantity),
          total = weights.reduce((n, w) => n + w, 0n),
          normal = count ? cents(rounded(total * qualifying, count)) : 0n,
          target = BigInt(groups) * cents(fixed(rule.bundlePrice));
        if (normal > target) discounts = distribute(normal - target, weights);
      }
    } else {
      let groups: bigint | null = null;
      for (const item of rule.items) {
        const i = lines.findIndex(
          (l) => l.productId === item.productId && l.unit === "each",
        );
        if (i < 0 || !weights[i]) {
          groups = 0n;
          break;
        }
        const available =
          fixed(lines[i]!.quantity, 3) / 1000n / BigInt(item.quantity);
        groups = groups === null || available < groups ? available : groups;
      }
      if (groups) {
        const selected = weights.map((w, i) => {
            const item = rule.items.find(
              (p) => p.productId === lines[i]!.productId,
            );
            return item
              ? cents(
                  rounded(
                    w * groups! * BigInt(item.quantity) * 1000n,
                    fixed(lines[i]!.quantity, 3),
                  ),
                )
              : 0n;
          }),
          normal = selected.reduce((a, b) => a + b, 0n),
          target = groups * cents(fixed(rule.bundlePrice));
        if (normal > target) discounts = distribute(normal - target, selected);
      }
    }
    discounts.forEach((d, i) => {
      const remaining = bases[i]! - allocations[i]!;
      d = d > remaining ? remaining : d;
      if (d > 0n) {
        allocations[i] = allocations[i]! + d;
        seen.add(i + ":" + campaign.stack_group);
        applied[i]!.push(campaign.id);
        if (!campaign.stackable) used.add(i + ":" + campaign.stack_group);
      }
    });
  }
  return lines.map((line, i) => ({
    ...line,
    campaignDiscount: decimal(allocations[i]!),
    campaignIds: applied[i]!,
  }));
}
