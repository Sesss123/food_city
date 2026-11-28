import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  calculate,
  decimal,
  fixed,
  refundAmount,
  reconcile,
  validateTenders,
  type ResolvedLine,
} from "./engine.js";
import { paymentStatus, PaymentRegistry, transitionPayment, transitionRefund, validateExternalPayment } from "./payments.js";
import { reconcileProviderSettlement } from "./reconciliation.js";
import { verifyWebhookSignature } from "./payment-webhooks.js";
import { createHmac } from "node:crypto";
import { basketSchema, checkoutSchema } from "@retail/validation";
const line = (changes: Partial<ResolvedLine> = {}): ResolvedLine => ({
  productId: randomUUID(),
  sku: "UNIT_TEST",
  name: "Test fixture",
  unit: "each",
  quantity: "1",
  price: "100.0000",
  taxBps: 0,
  taxInclusive: true,
  discountBps: 0,
  promotionBps: 0,
  ...changes,
});
describe("checkout fixed-point engine", () => {
  it("rejects multiplication that exceeds PostgreSQL monetary precision", () =>
    expect(() =>
      calculate([line({ price: "999999999999999", quantity: "999999" })]),
    ).toThrow("monetary bounds"));
  it("prices weighed quantities exactly to the currency minor unit", () => {
    const quote = calculate([
      line({ unit: "kg", quantity: "0.375", price: "299.9000" }),
    ]);
    expect(quote.total).toBe("112.4600");
    expect(quote.lines[0]?.quantity).toBe("0.375");
  });
  it("rejects fractional unit products, zero quantities, duplicate products and invalid rates", () => {
    for (const changes of [
      { quantity: "0" },
      { quantity: "0.5" },
      { taxBps: 10001 },
      { discountBps: -1 },
    ])
      expect(() => calculate([line(changes)])).toThrow();
    const product = line();
    expect(() => calculate([product, product])).toThrow();
  });
  it("uses the best line discount without stacking promotion and manual discount", () => {
    const quote = calculate([line({ discountBps: 1000, promotionBps: 1500 })]);
    expect(quote.total).toBe("85.0000");
    expect(quote.manualDiscount).toBe("0.0000");
    expect(
      calculate([line({ discountBps: 2000, promotionBps: 1500 })])
        .manualDiscount,
    ).toBe("20.0000");
  });
  it("allocates coupon remainders deterministically without losing a cent", () => {
    const quote = calculate(
      [
        line({ price: "0.05" }),
        line({ price: "0.05" }),
        line({ price: "0.05" }),
      ],
      { kind: "fixed", value: "0.01", minimum: "0" },
    );
    expect(quote.total).toBe("0.1400");
    expect(
      quote.lines.reduce((sum, l) => sum + fixed(l.couponDiscount), 0n),
    ).toBe(100n);
  });
  it("calculates inclusive and exclusive configurable taxes without invented rates", () => {
    expect(calculate([line({ price: "118", taxBps: 1800 })]).tax).toBe(
      "18.0000",
    );
    const exclusive = calculate([
      line({ price: "100", taxBps: 1800, taxInclusive: false }),
    ]);
    expect(exclusive.total).toBe("118.0000");
    expect(exclusive.tax).toBe("18.0000");
  });
  it("enforces coupon minimum spend and percent arithmetic", () => {
    expect(() =>
      calculate([line()], { kind: "fixed", value: "10", minimum: "200" }),
    ).toThrow();
    expect(
      calculate([line()], { kind: "percent", value: "12.5", minimum: "0" })
        .total,
    ).toBe("87.5000");
  });
  it("validates split tender coverage and returns cash change only", () => {
    expect(
      validateTenders("100", [
        { method: "card", amount: "60", attemptId: randomUUID() },
        { method: "cash", amount: "50" },
      ]),
    ).toEqual({ cashApplied: "40.0000", change: "10.0000" });
    expect(() =>
      validateTenders("100", [{ method: "cash", amount: "99" }]),
    ).toThrow();
    expect(() =>
      validateTenders("100", [
        { method: "card", amount: "101", attemptId: randomUUID() },
      ]),
    ).toThrow();
    expect(() =>
      validateTenders("100", [{ method: "card", amount: "100" }]),
    ).toThrow();
  });
  it("rejects fractional-cent tenders and provider-attempt reuse", () => {
    expect(() =>
      validateTenders("1", [{ method: "cash", amount: "1.001" }]),
    ).toThrow();
    const id = randomUUID();
    expect(() =>
      validateTenders("100", [
        { method: "card", amount: "50", attemptId: id },
        { method: "card", amount: "50", attemptId: id },
      ]),
    ).toThrow();
  });
  it("refunds cumulative quantities without over-refunding rounding residue", () => {
    const first = refundAmount("1", "3", "0", "0", "1"),
      second = refundAmount("1", "3", "1", first, "1");
    expect(first).toBe("0.3300");
    expect(second).toBe("0.3400");
    expect(refundAmount("1", "3", "2", "0.67", "1")).toBe("0.3300");
    expect(() => refundAmount("1", "3", "2", "0.67", "2")).toThrow();
  });
  it("reconciles actual applied cash, refunds and cash movements", () =>
    expect(reconcile("1000", "4500", "300", "100", "800", "4490")).toEqual({
      expectedCash: "4500.0000",
      countedCash: "4490.0000",
      variance: "-10.0000",
    }));
  it("retains precision beyond JavaScript safe integers", () =>
    expect(decimal(fixed("90071992547409.9999"))).toBe("90071992547409.9999"));
  it("times out pending payments and never converts unavailable into settlement", () => {
    expect(paymentStatus("pending", new Date(0))).toBe("timed_out");
    expect(paymentStatus("settled", new Date(0))).toBe("settled");
    expect(new PaymentRegistry().unavailable("card").status).toBe(
      "unavailable",
    );
  });
  it("rejects client price, organization and settlement injection", () => {
    expect(
      basketSchema.safeParse({
        terminalId: randomUUID(),
        shiftId: randomUUID(),
        lines: [{ productId: randomUUID(), quantity: "1", price: "0.01" }],
      }).success,
    ).toBe(false);
    expect(
      checkoutSchema.safeParse({
        quoteId: randomUUID(),
        idempotencyKey: randomUUID(),
        tenders: [{ method: "card", amount: "100", settled: true }],
      }).success,
    ).toBe(false);
  });
  it("verifies signed payment webhooks and rejects tampering/replay windows", () => {
    const secret = "a".repeat(32), body = '{"id":"evt-1"}', timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
    expect(verifyWebhookSignature(secret, body, signature, timestamp)).toBe(true);
    expect(verifyWebhookSignature(secret, body + " ", signature, timestamp)).toBe(false);
    expect(verifyWebhookSignature(secret, body, signature, String(Number(timestamp) - 1000), Date.now(), 300)).toBe(false);
  });
  it("enforces payment/refund state transitions and provider amount validation", () => {
    expect(transitionPayment("pending", "settled")).toBe("settled");
    expect(() => transitionPayment("settled", "failed")).toThrow();
    expect(transitionRefund("pending", "succeeded")).toBe("succeeded");
    expect(() => transitionRefund("succeeded", "pending")).toThrow();
    expect(() => validateExternalPayment("10.00", "LKR", "9.00")).toThrow();
  });
  it("reconciles provider gross, fees and local refunds using fixed precision", () => {
    expect(reconcileProviderSettlement({ providerGross: "100.00", providerFee: "2.50", localGross: "100.00", localRefunds: "0" })).toEqual({ net: "97.5000", status: "matched" });
    expect(reconcileProviderSettlement({ providerGross: "100.00", providerFee: "2.50" }).status).toBe("missing_local");
  });
});
