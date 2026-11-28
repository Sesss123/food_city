import { IdentityApi } from "./identity.js";
import { posDraftSchema } from "@retail/validation";
import { healthSchema } from "@retail/validation";
import {
  posApprovalResponseSchema,
  refundReceiptSchema,
  recoverCheckoutSchema,
  shiftCloseResponseSchema,
  reconciliationSchema,
} from "@retail/validation";
export type PosDraft = z.infer<typeof posDraftSchema>;
export const parsePosDraft = (value: unknown) => posDraftSchema.parse(value);
import {
  basketSchema,
  currentShiftSchema,
  customerListSchema,
  heldListSchema,
  paymentStatusSchema,
  posProductsSchema,
  posResultSchema,
  posShiftSchema,
  posTerminalsSchema,
  quoteViewSchema,
  receiptSchema,
  refundViewSchema,
  type BasketInput,
  type CheckoutInput,
  type z,
  type posProductSchema,
} from "@retail/validation";
export type PosProduct = z.infer<typeof posProductSchema>;
export type PosQuote = z.infer<typeof quoteViewSchema>;
export type PosReceipt = z.infer<typeof receiptSchema>;
export const parsePosReceipt = (value: unknown) => receiptSchema.parse(value);
export type PosShift = z.infer<typeof posShiftSchema>;
export type PosBasket = BasketInput;
export type PosCheckout = CheckoutInput;
export class PosApi {
  constructor(private readonly api: IdentityApi) {}
  health() {
    return this.api.request("health/ready", healthSchema);
  }
  terminals() {
    return this.api.request("pos/terminals", posTerminalsSchema);
  }
  search(terminalId: string, q: string, after?: string) {
    return this.api.request(
      "pos/products?" +
        new URLSearchParams({ terminalId, q, ...(after ? { after } : {}) }),
      posProductsSchema,
    );
  }
  lookup(terminalId: string, code: string) {
    return this.api.request(
      "pos/lookup?" + new URLSearchParams({ terminalId, code }),
      posProductsSchema,
    );
  }
  createProduct(input: { sku: string; name: string; unit: "each" | "kg"; plu: string | null; categoryId: string | null; barcodes: string[] }) {
    return this.api.mutate("pos/setup/products", input);
  }
  updateProduct(id: string, input: { sku: string; name: string; unit: "each" | "kg"; plu: string | null; categoryId: string | null; barcodes: string[] }) {
    return this.api.mutate("pos/setup/products/" + id + "/update", { ...input, id });
  }
  branchCatalog(branchId: string, q = "") {
    return this.api.request("pos/setup/branches/" + branchId + "/catalog?" + new URLSearchParams({ q }), { parse: (value: unknown) => value as Array<Record<string, unknown>> });
  }
  setBranchCatalog(branchId: string, productId: string, active: boolean) {
    return this.api.request("pos/setup/branches/" + branchId + "/catalog", { parse: (value: unknown) => value as { branchId: string; productId: string; active: boolean } }, "POST", { productId, active });
  }
  bulkBranchCatalog(branchId: string, productIds: string[], active: boolean) {
    return this.api.request("pos/setup/branches/" + branchId + "/catalog/bulk", { parse: (value: unknown) => value as { updated: number } }, "POST", { productIds, active });
  }
  currentShift(terminalId: string) {
    return this.api.request(
      "pos/shifts/current?" + new URLSearchParams({ terminalId }),
      { parse: (value: unknown) => {
        if (value === null || (typeof value === "object" && value !== null && Object.keys(value).length === 0)) return null;
        return currentShiftSchema.parse(value);
      } },
    );
  }
  openShift(terminalId: string, openingFloat: string, idempotencyKey: string) {
    return this.api.request("pos/shifts", posShiftSchema, "POST", {
      terminalId,
      openingFloat,
      idempotencyKey,
    });
  }
  quote(basket: BasketInput) {
    return this.api.request("pos/quotes", quoteViewSchema, "POST", basket);
  }
  checkout(input: CheckoutInput) {
    return this.api.request("pos/checkout", receiptSchema, "POST", input);
  }
  recover(key: string) {
    return this.api.request(
      "pos/checkout/recover",
      recoverCheckoutSchema,
      "POST",
      {
        key,
      },
    );
  }
  receipt(reference: string) {
    return this.api.request(
      "pos/receipts/" + encodeURIComponent(reference),
      receiptSchema,
    );
  }
  reprint(reference: string) {
    return this.api.request(
      "pos/receipts/" + encodeURIComponent(reference) + "/reprint",
      receiptSchema,
      "POST",
      {},
    );
  }
  customers(terminalId: string, q: string) {
    return this.api.request(
      "pos/customers?" + new URLSearchParams({ terminalId, q }),
      customerListSchema,
    );
  }
  hold(basket: BasketInput, label: string, idempotencyKey: string) {
    return this.api.request("pos/held", posResultSchema, "POST", {
      basket,
      label,
      idempotencyKey,
    });
  }
  held() {
    return this.api.request("pos/held", heldListSchema);
  }
  resume(id: string, terminalId: string, shiftId: string) {
    return this.api.request(
      "pos/held/" + id + "/resume",
      basketSchema,
      "POST",
      { terminalId, shiftId },
    );
  }
  approval(quoteId: string, kind: "discount" | "refund") {
    return this.api.request(
      "pos/approvals",
      posApprovalResponseSchema,
      "POST",
      {
        quoteId,
        kind,
      },
    );
  }
  attempt(
    quoteId: string,
    method: "card" | "qr",
    amount: string,
    idempotencyKey: string,
  ) {
    return this.api.request("pos/payments", paymentStatusSchema, "POST", {
      quoteId,
      method,
      amount,
      idempotencyKey,
    });
  }
  reconciliation(id: string) {
    return this.api.request(
      "pos/shifts/" + id + "/reconciliation",
      reconciliationSchema,
    );
  }
  closeShift(
    id: string,
    countedCash: string,
    reason: string,
    idempotencyKey: string,
  ) {
    return this.api.request(
      "pos/shifts/" + id + "/close",
      shiftCloseResponseSchema,
      "POST",
      { countedCash, reason, idempotencyKey },
    );
  }
  cash(
    id: string,
    kind: "in" | "out",
    amount: string,
    reason: string,
    idempotencyKey: string,
  ) {
    return this.api.request(
      "pos/shifts/" + id + "/cash",
      posResultSchema,
      "POST",
      { kind, amount, reason, idempotencyKey },
    );
  }
  refundQuote(input: {
    saleId: string;
    terminalId: string;
    shiftId: string;
    items: { lineId: string; quantity: string }[];
    reason: string;
    restock: boolean;
  }) {
    return this.api.request(
      "pos/refunds/quotes",
      refundViewSchema,
      "POST",
      input,
    );
  }
  refund(
    quoteId: string,
    approvalId: string | undefined,
    idempotencyKey: string,
  ) {
    return this.api.request("pos/refunds", refundReceiptSchema, "POST", {
      quoteId,
      approvalId,
      idempotencyKey,
    });
  }
}
