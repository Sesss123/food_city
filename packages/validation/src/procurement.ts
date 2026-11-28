import { z } from "zod";
const id = z.uuid(),
  text = z.string().trim().min(1),
  money = z.string().regex(/^(0|[1-9]\d{0,12})(\.\d{1,4})?$/),
  qty = z.string().regex(/^(0|[1-9]\d{0,12})(\.\d{1,3})?$/),
  date = z.iso.date();
const base = { sourceEvent: id, branchId: id };
export const procurementKinds = [
  "requisition",
  "order",
  "invoice",
  "return",
  "credit",
  "payment",
] as const;
export const procurementLineSchema = z
  .object({
    productId: id,
    quantity: qty,
    unitCost: money,
    taxBps: z.number().int().min(0).max(10000),
    orderLineId: id.optional(),
    positionId: id.optional(),
    agreementId: id.optional(),
  })
  .strict();
export const procurementCommands = {
  supplier: z
    .object({
      ...base,
      code: text.max(40),
      name: text.max(200),
      address: z.string().max(1000),
      taxReference: z.string().max(100),
      paymentDays: z.number().int().min(0).max(365),
      active: z.boolean(),
      version: z.number().int().positive().optional(),
    })
    .strict(),
  contact: z
    .object({
      ...base,
      supplierId: id,
      name: text.max(150),
      email: z.email().nullable(),
      phone: z.string().max(40).nullable(),
      position: z.string().max(100),
    })
    .strict(),
  agreement: z
    .object({
      ...base,
      supplierId: id,
      productId: id,
      supplierSku: text.max(100),
      unitCost: money,
      minimumQuantity: qty,
      startsOn: date,
      endsOn: date,
      leadDays: z.number().int().min(0).max(365),
    })
    .strict(),
  policy: z
    .object({
      ...base,
      quantityToleranceBps: z.number().int().min(0).max(1000),
      steps: z
        .array(
          z
            .object({
              minimum: money,
              permission: z.enum([
                "purchases.approve",
                "purchases.approve.high",
              ]),
            })
            .strict(),
        )
        .min(1)
        .max(5),
    })
    .strict(),
  create: z
    .object({
      ...base,
      kind: z.enum(procurementKinds),
      supplierId: id,
      reference: text.max(120),
      reason: text.max(1000),
      parentId: id.optional(),
      revisionOf: id.optional(),
      expectedOn: date.nullable(),
      dueOn: date.nullable(),
      amount: money.optional(),
      lines: z.array(procurementLineSchema).max(200),
    })
    .strict(),
  submit: z.object({ ...base }).strict(),
  decide: z
    .object({ ...base, approved: z.boolean(), note: text.max(1000) })
    .strict(),
  cancel: z.object({ ...base, reason: text.max(1000) }).strict(),
  delivery: z
    .object({
      ...base,
      deliveryReference: text.max(120),
      expectedOn: date.nullable(),
      lines: z
        .array(z.object({ orderLineId: id, quantity: qty }).strict())
        .min(1)
        .max(200),
    })
    .strict(),
  "delivery-close": z
    .object({ ...base, grnId: id, reason: text.max(1000) })
    .strict(),
  match: z.object({ ...base }).strict(),
  post: z.object({ ...base }).strict(),
  settle: z
    .object({
      ...base,
      externalReference: text.max(150),
      evidenceDocument: id,
      settledOn: date,
    })
    .strict(),
  upload: z
    .object({
      ...base,
      name: text.max(150),
      mime: z.enum(["application/pdf", "text/plain"]),
      base64: z.string().min(1).max(2796204),
    })
    .strict(),
  pdf: z.object({ ...base }).strict(),
} as const;
export type ProcurementCommand = keyof typeof procurementCommands;
export const procurementQuerySchema = z
  .object({
    branchId: id,
    q: z.string().max(120).default(""),
    state: z.string().max(20).optional(),
    supplierId: id.optional(),
    kind: z.enum(procurementKinds).optional(),
    page: z.coerce.number().int().min(1).max(10000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    sort: z.enum(["created", "name", "reference"]).default("created"),
    direction: z.enum(["asc", "desc"]).default("desc"),
  })
  .strict();
export const procurementRow = z.record(z.string(), z.unknown());
export const procurementPage = z.object({
  items: z.array(procurementRow),
  total: z.number().int().nonnegative(),
});
export const procurementDetail = z
  .object({
    id,
    kind: z.enum(procurementKinds),
    state: z.string(),
    lines: z.array(procurementRow),
    decisions: z.array(procurementRow),
    events: z.array(procurementRow),
    files: z.array(procurementRow),
  })
  .passthrough();
export const procurementResult = z
  .object({ id, state: z.string().optional() })
  .passthrough();
