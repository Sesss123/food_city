import { z } from "zod";
export const posErrorMessages = {
  POS_LOOKUP_AMBIGUOUS:
    "This code matches more than one product. Ask an administrator to correct the barcode/PLU/SKU mapping.",
  POS_STOCK_INSUFFICIENT:
    "Insufficient branch stock. Your basket is retained; adjust quantities and recalculate.",
  POS_QUOTE_EXPIRED:
    "The price quote expired or was already completed. Check the previous outcome before recalculating.",
  POS_PAYMENT_UNSETTLED:
    "The external payment is not verified as settled. Do not take a second payment until reconciled.",
  POS_TENDER_INVALID:
    "Tender amounts do not cover the balance, use fractional cents, or reuse a payment attempt.",
  POS_SHIFT_CLOSED:
    "The shift is closed or belongs to another terminal. Your basket is retained.",
  POS_COUPON_UNAVAILABLE:
    "The coupon expired, reached its usage limit, or is not valid at this branch.",
  POS_RETURN_LIMIT: "The requested return exceeds the remaining sold quantity.",
} as const;
const id = z.uuid(),
  money = z.string().regex(/^(0|[1-9]\d{0,10})(\.\d{1,4})?$/),
  cash = z.string().regex(/^(0|[1-9]\d{0,10})(\.\d{1,2})?$/),
  quantity = z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,3})?$/);
export const basketSchema = z
  .object({
    terminalId: id,
    shiftId: id,
    heldId: id.nullable().default(null),
    customerId: id.nullable().default(null),
    coupon: z.string().trim().max(64).default(""),
    redeemPoints: z
      .string()
      .regex(/^(0|[1-9]\d{0,12})$/)
      .optional(),
    lines: z
      .array(
        z
          .object({
            productId: id,
            quantity,
            discountBps: z.number().int().min(0).max(10000).default(0),
          })
          .strict(),
      )
      .min(1)
      .max(200),
  })
  .strict();
export const openShiftSchema = z
  .object({ terminalId: id, openingFloat: cash, idempotencyKey: id })
  .strict();
export const closeShiftSchema = z
  .object({
    countedCash: cash,
    reason: z.string().trim().min(1).max(300),
    idempotencyKey: id,
  })
  .strict();
export const checkoutSchema = z
  .object({
    quoteId: id,
    saleId: id.optional(),
    tenders: z
      .array(
        z
          .object({
            method: z.enum(["cash", "card", "qr"]),
            amount: cash,
            attemptId: id.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
    approvalId: id.optional(),
    idempotencyKey: id,
  })
  .strict();
export const cashMovementSchema = z
  .object({
    kind: z.enum(["in", "out"]),
    amount: cash,
    reason: z.string().trim().min(3).max(300),
    idempotencyKey: id,
  })
  .strict();
export const holdSchema = z
  .object({
    basket: basketSchema,
    label: z.string().trim().min(1).max(100),
    idempotencyKey: id,
  })
  .strict();
export const paymentAttemptSchema = z
  .object({
    quoteId: id,
    method: z.enum(["card", "qr"]),
    amount: cash,
    idempotencyKey: id,
  })
  .strict();
export const offlineSaleSchema = z.object({
  saleId: id,
  idempotencyKey: id,
  terminalId: id,
  shiftId: id,
  snapshotVersion: z.string().trim().min(1).max(128),
  snapshotHash: z.string().regex(/^[a-f0-9]{64}$/i),
  lines: z.array(z.object({ productId: id, quantity }).strict()).min(1).max(300),
  cashAmount: cash,
}).strict();
export const posSearchSchema = z
  .object({
    terminalId: id,
    q: z.string().trim().max(100).default(""),
    after: id.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(24),
  })
  .strict();
export const refundQuoteSchema = z
  .object({
    saleId: id,
    terminalId: id,
    shiftId: id,
    items: z
      .array(z.object({ lineId: id, quantity }).strict())
      .min(1)
      .max(200),
    reason: z.string().trim().min(3).max(300),
    restock: z.boolean(),
  })
  .strict();
export const commitRefundSchema = z
  .object({ quoteId: id, approvalId: id.optional(), idempotencyKey: id })
  .strict();
export const posApprovalSchema = z
  .object({ quoteId: id, kind: z.enum(["discount", "refund"]) })
  .strict();
export const productSetupSchema = z
  .object({
    sku: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(200),
    unit: z.enum(["each", "kg"]),
    plu: z.string().trim().min(1).max(32).nullable().default(null),
    barcodes: z
      .array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/))
      .max(10)
      .default([]),
    categoryId: id.nullable().default(null),
  })
  .strict();
export const productUpdateSchema = productSetupSchema.extend({ id }).strict();
export const categorySetupSchema = z.object({
  code: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(200),
  parentId: id.nullable().default(null),
  active: z.boolean().default(true),
}).strict();
export const branchCatalogQuerySchema = z.object({
  q: z.string().trim().max(100).default(""),
}).strict();
export const branchCatalogMutationSchema = z.object({
  productId: id,
  active: z.boolean(),
}).strict();
export const branchCatalogBulkSchema = z.object({
  productIds: z.array(id).min(1).max(200),
  active: z.boolean(),
}).strict();
export const productMasterSchema = z.object({
  canonicalSku: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(200),
  unit: z.enum(["each", "kg"]),
  primaryBarcode: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable().default(null),
}).strict();
export const productMasterQuerySchema = z.object({ q: z.string().trim().max(100).default("") }).strict();
export const productMasterImportSchema = z.object({ masterProductId: id }).strict();
export const productMasterRequestSchema = z.object({ name: z.string().trim().min(1).max(200), proposedSku: z.string().trim().min(1).max(64), barcode: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable().default(null), unit: z.enum(["each", "kg"]), description: z.string().trim().max(1000).default("") }).strict();
export const productMasterRequestDecisionSchema = z.object({ status: z.enum(["APPROVED", "REJECTED", "NEEDS_CHANGES"]), reason: z.string().trim().min(1).max(500) }).strict();
export const productMasterRequestResubmitSchema = productMasterRequestSchema;
export const priceSetupSchema = z
  .object({
    branchId: id,
    productId: id,
    price: money,
    taxBps: z.number().int().min(0).max(10000),
    taxInclusive: z.boolean(),
  })
  .strict();
export const stockReceiptSchema = z
  .object({
    branchId: id,
    productId: id,
    quantity,
    reference: z.string().min(1).max(100),
    idempotencyKey: id,
  })
  .strict();
export const customerSetupSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    memberCode: z.string().trim().min(1).max(64),
    phone: z
      .string()
      .regex(/^[+0-9 -]{7,32}$/)
      .nullable()
      .default(null),
  })
  .strict();
export const couponSetupSchema = z
  .object({
    branchId: id,
    code: z.string().trim().min(1).max(64),
    kind: z.enum(["percent", "fixed"]),
    value: money,
    minimum: money,
    usageLimit: z.number().int().min(1).max(1000000),
    startsAt: z.iso.datetime({ offset: true }),
    endsAt: z.iso.datetime({ offset: true }),
  })
  .strict();
export const promotionSetupSchema = z
  .object({
    branchId: id,
    productId: id.nullable(),
    name: z.string().min(1).max(100),
    discountBps: z.number().int().min(1).max(10000),
    startsAt: z.iso.datetime({ offset: true }),
    endsAt: z.iso.datetime({ offset: true }),
  })
  .strict();
export type BasketInput = z.infer<typeof basketSchema>;
export type CheckoutInput = z.infer<typeof checkoutSchema>;
export const posProductSchema = z.object({
  id,
  sku: z.string(),
  name: z.string(),
  unit: z.enum(["each", "kg"]),
  plu: z.string().nullable(),
  price: z.string(),
  taxBps: z.number(),
  taxInclusive: z.boolean(),
  stock: z.string(),
});
export const posProductsSchema = z.object({
  items: z.array(posProductSchema),
  next: z.string().nullable(),
});
export const posTerminalsSchema = z.array(
  z.object({ id, branchId: id, code: z.string(), branch: z.string() }),
);
export const posShiftSchema = z.object({
  id,
  terminalId: id,
  openingFloat: z.string(),
  openedAt: z.string(),
  closedAt: z.string().nullable(),
  expectedCash: z.string().nullable(),
  countedCash: z.string().nullable(),
  variance: z.string().nullable(),
});
export const currentShiftSchema = posShiftSchema.nullable();
export const quoteViewSchema = z.object({
  id,
  expiresAt: z.string(),
  approvalRequired: z.boolean(),
  lines: z.array(
    z.object({
      productId: id,
      sku: z.string(),
      name: z.string(),
      unit: z.enum(["each", "kg"]),
      quantity: z.string(),
      price: z.string(),
      taxBps: z.number(),
      taxInclusive: z.boolean(),
      discountBps: z.number(),
      promotionBps: z.number(),
      base: z.string(),
      discount: z.string(),
      couponDiscount: z.string(),
      tax: z.string(),
      total: z.string(),
    }),
  ),
  subtotal: z.string(),
  discount: z.string(),
  tax: z.string(),
  total: z.string(),
  manualDiscount: z.string(),
  loyaltyRedemption:z.object({points:z.string(),amount:z.string(),policyId:id}).optional(),
});
export const receiptSchema = z.object({
  id,
  organizationName: z.string(),
  branchName: z.string(),
  terminalCode: z.string(),
  receiptNumber: z.string(),
  createdAt: z.string(),
  currency: z.string(),
  total: z.string(),
  tax: z.string(),
  discount: z.string(),
  change: z.string(),
  branchId: id,
  terminalId: id,
  lines: z.array(
    z.object({
      id,
      productId: id,
      name: z.string(),
      sku: z.string(),
      unit: z.enum(["each", "kg"]),
      quantity: z.string(),
      returnedQuantity: z.string(),
      total: z.string(),
      tax: z.string(),
    }),
  ),
  tenders: z.array(
    z.object({ method: z.string(), amount: z.string(), applied: z.string() }),
  ),
});
export const customerListSchema = z.array(
  z.object({
    id,
    name: z.string(),
    memberCode: z.string(),
    phone: z.string().nullable(),
    points: z.string(),
  }),
);
export const heldListSchema = z.array(
  z.object({ id, label: z.string(), createdAt: z.string() }),
);
export const paymentStatusSchema = z.object({
  id,
  status: z.enum(["unavailable", "pending", "settled", "failed", "timed_out"]),
  method: z.enum(["card", "qr"]),
  amount: z.string(),
  message: z.string(),
});
export const refundViewSchema = z.object({
  id,
  amount: z.string(),
  approvalRequired: z.boolean(),
  expiresAt: z.string(),
});
export const posResultSchema = z.record(z.string(), z.unknown());
export const posApprovalResponseSchema = z.object({
  id: z.uuid(),
  status: z.literal("pending"),
  message: z.string(),
});
export const refundReceiptSchema = z.object({
  id: z.uuid(),
  receiptNumber: z.string(),
  amount: z.string(),
  method: z.literal("cash"),
});
export const recoverCheckoutSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("committed"), receipt: receiptSchema }),
  z.object({ status: z.literal("canceled") }),
]);
export const shiftCloseResponseSchema = z.object({
  id: z.uuid(),
  expectedCash: z.string(),
  countedCash: z.string(),
  variance: z.string(),
});
export const reconciliationSchema = z.object({
  sales: z.string(),
  refunds: z.string(),
  cash_in: z.string(),
  cash_out: z.string(),
  openingFloat: z.string(),
  expectedCash: z.string(),
  countedCash: z.string(),
  variance: z.string(),
});
export const posDraftSchema = z.object({
  terminalId: z.string(),
  heldId: id.nullable().default(null),
  lines: z
    .array(
      z.object({
        product: posProductSchema,
        quantity: z.string(),
        discountBps: z.number().int(),
      }),
    )
    .max(200),
  coupon: z.string(),
  redeemPoints:z.string().optional(),
  customerId: z.string().nullable(),
  pending: checkoutSchema.nullable(),
  pendingQuote: quoteViewSchema.nullable(),
});
