import {
  fixed,
  decimal,
  rounded,
  cents,
  settlement,
} from "../common/decimal.js";
export {
  fixed,
  decimal,
  rounded,
  cents,
  settlement,
} from "../common/decimal.js";
export interface ResolvedLine {
  productId: string;
  sku: string;
  name: string;
  unit: "each" | "kg";
  quantity: string;
  price: string;
  taxBps: number;
  taxInclusive: boolean;
  discountBps: number;
  promotionBps: number;
  campaignDiscount?: string;
  campaignIds?: string[];
  taxRuleId?: string;
  taxVersion?: number;
}
export interface CouponRule {
  kind: "fixed" | "percent";
  value: string;
  minimum: string;
}
export interface PricedLine extends ResolvedLine {
  base: string;
  discount: string;
  couponDiscount: string;
  tax: string;
  total: string;
}
export interface PricedBasket {
  lines: PricedLine[];
  subtotal: string;
  discount: string;
  tax: string;
  total: string;
  manualDiscount: string;
  forceDiscountApproval?: boolean;
  loyaltyRedemption?: { points: string; amount: string; policyId: string };
}
export function calculate(
  lines: ResolvedLine[],
  coupon?: CouponRule,
): PricedBasket {
  if (
    !lines.length ||
    lines.length > 200 ||
    new Set(lines.map((l) => l.productId)).size !== lines.length
  )
    throw new Error("Basket requires 1–200 unique products");
  let manual = 0n;
  const prepared = lines.map((line) => {
    const qty = fixed(line.quantity, 3);
    if (
      qty <= 0n ||
      qty > 999999999n ||
      (line.unit === "each" && qty % 1000n !== 0n)
    )
      throw new Error("Invalid unit quantity");
    for (const rate of [line.discountBps, line.promotionBps, line.taxBps])
      if (!Number.isInteger(rate) || rate < 0 || rate > 10000)
        throw new Error("Invalid rate");
    const base = cents(rounded(fixed(line.price) * qty, 1000n));
    if (base > 9999999999999999999n)
      throw new Error("Line exceeds database monetary bounds");
    const percentDiscount = cents(
      rounded(
        base * BigInt(Math.max(line.discountBps, line.promotionBps)),
        10000n,
      ),
    );
    const advanced = fixed(line.campaignDiscount ?? "0");
    const discount =
      advanced > percentDiscount
        ? advanced > base
          ? base
          : advanced
        : percentDiscount;
    if (line.discountBps > line.promotionBps && percentDiscount >= advanced)
      manual += discount;
    return { line, base, discount, net: base - discount };
  });
  const eligible = prepared.reduce((n, l) => n + l.net, 0n);
  let couponValue = 0n;
  if (coupon) {
    if (eligible < fixed(coupon.minimum))
      throw new Error("Coupon minimum spend not met");
    couponValue =
      coupon.kind === "fixed"
        ? cents(fixed(coupon.value))
        : cents(rounded(eligible * fixed(coupon.value), 1000000n));
    if (couponValue > eligible) couponValue = eligible;
  }
  // Allocate in currency minor units; final nonzero line receives the exact remainder.
  let remainder = couponValue;
  const last = prepared.findLastIndex((l) => l.net > 0n);
  const output = prepared.map(({ line, base, discount, net }, i) => {
    const allocated =
      i === last
        ? remainder
        : eligible === 0n
          ? 0n
          : ((couponValue * net) / eligible / 100n) * 100n;
    remainder -= allocated;
    const after = net - allocated;
    const tax = line.taxInclusive
      ? cents(rounded(after * BigInt(line.taxBps), BigInt(10000 + line.taxBps)))
      : cents(rounded(after * BigInt(line.taxBps), 10000n));
    return {
      ...line,
      base: decimal(base),
      discount: decimal(discount),
      couponDiscount: decimal(allocated),
      tax: decimal(tax),
      total: decimal(after + (line.taxInclusive ? 0n : tax)),
    };
  });
  const sum = (key: "base" | "discount" | "tax" | "total") =>
    output.reduce((n, l) => n + fixed(l[key]), 0n);
  const total = sum("total");
  if (total > 9999999999999999999n)
    throw new Error("Basket exceeds database monetary bounds");
  if (total <= 0n) throw new Error("Sale total must be positive");
  return {
    lines: output,
    subtotal: decimal(sum("base")),
    discount: decimal(sum("discount") + couponValue),
    tax: decimal(sum("tax")),
    total: decimal(total),
    manualDiscount: decimal(manual),
  };
}
export interface Tender {
  method: "cash" | "card" | "qr";
  amount: string;
  attemptId?: string | undefined;
}
export function validateTenders(total: string, tenders: Tender[]) {
  if (!tenders.length || tenders.length > 8)
    throw new Error("Require 1–8 tenders");
  let cash = 0n,
    external = 0n;
  const attempts = new Set<string>();
  for (const tender of tenders) {
    const amount = settlement(tender.amount);
    if (amount <= 0n) throw new Error("Positive tender required");
    if (tender.method === "cash") {
      if (tender.attemptId) throw new Error("Cash has no provider attempt");
      cash += amount;
    } else {
      if (!tender.attemptId || attempts.has(tender.attemptId))
        throw new Error("Unique settled payment attempt required");
      attempts.add(tender.attemptId);
      external += amount;
    }
  }
  const due = settlement(total);
  if (external > due || cash + external < due)
    throw new Error("Tender does not cover the exact balance");
  return {
    cashApplied: decimal(due - external),
    change: decimal(cash + external - due),
  };
}
export function refundAmount(
  total: string,
  sold: string,
  alreadyReturned: string,
  alreadyRefunded: string,
  requested: string,
) {
  const q = fixed(requested, 3),
    original = fixed(sold, 3),
    previous = fixed(alreadyReturned, 3);
  if (q <= 0n || previous + q > original)
    throw new Error("Refund exceeds remaining quantity");
  const cumulative = cents(rounded(fixed(total) * (previous + q), original));
  return decimal(cumulative - fixed(alreadyRefunded));
}
export function reconcile(
  opening: string,
  sales: string,
  refunds: string,
  cashIn: string,
  cashOut: string,
  counted: string,
) {
  const expected =
    fixed(opening) +
    fixed(sales) -
    fixed(refunds) +
    fixed(cashIn) -
    fixed(cashOut);
  return {
    expectedCash: decimal(expected),
    countedCash: decimal(settlement(counted)),
    variance: decimal(settlement(counted) - expected),
  };
}
