import { z } from "zod";
const id = z.uuid(),
  money = z.string().regex(/^(0|[1-9]\d{0,12})(\.\d{1,4})?$/),
  points = z.string().regex(/^(0|[1-9]\d{0,12})$/),
  text = z.string().trim().min(1),
  base = { sourceEvent: id, branchId: id };
export const accountRoles = [
  "cash",
  "cash_clearing",
  "card",
  "qr",
  "revenue",
  "output_tax",
  "input_tax",
  "inventory",
  "cogs",
  "grni",
  "payable",
  "supplier_settlement",
  "variance",
  "transfer_clearing",
] as const;
export const campaignDefinition = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("percent"),
      products: z.array(id).min(1).max(100),
      bps: z.number().int().min(1).max(10000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("fixed"),
      products: z.array(id).min(1).max(100),
      amount: money,
    })
    .strict(),
  z
    .object({
      kind: z.literal("quantity"),
      products: z.array(id).min(1).max(100),
      minimum: points,
      bps: z.number().int().min(1).max(10000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("bogo"),
      products: z.array(id).min(1).max(100),
      buy: z.number().int().min(1).max(1000),
      free: z.number().int().min(1).max(1000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("mix"),
      products: z.array(id).min(2).max(100),
      quantity: z.number().int().min(2).max(1000),
      bundlePrice: money,
    })
    .strict(),
  z
    .object({
      kind: z.literal("bundle"),
      items: z
        .array(
          z
            .object({
              productId: id,
              quantity: z.number().int().min(1).max(1000),
            })
            .strict(),
        )
        .min(2)
        .max(30),
      bundlePrice: money,
    })
    .strict(),
]);
const journalLine = z
  .object({
    accountId: id,
    debit: money,
    credit: money,
    customerId: id.optional(),
    supplierId: id.optional(),
  })
  .strict();
export const financeCommands = {
  account: z
    .object({
      ...base,
      code: text.max(32),
      name: text.max(150),
      category: z.enum(["asset", "liability", "equity", "revenue", "expense"]),
      control: z.enum([
        "none",
        "cash",
        "receivable",
        "payable",
        "inventory",
        "tax",
      ]),
    })
    .strict(),
  period: z
    .object({
      ...base,
      name: text.max(80),
      startsOn: z.iso.date(),
      endsOn: z.iso.date(),
    })
    .strict(),
  profile: z
    .object({
      ...base,
      enabled: z.boolean(),
      startsAt: z.iso.datetime({ offset: true }),
      mappings: z
        .array(z.object({ role: z.enum(accountRoles), accountId: id }).strict())
        .length(accountRoles.length),
    })
    .strict(),
  journal: z
    .object({
      ...base,
      date: z.iso.date(),
      sourceRef: text.max(200),
      description: text.max(1000),
      flow: z.enum(["operating", "investing", "financing", "noncash"]),
      lines: z.array(journalLine).min(2).max(200),
    })
    .strict(),
  "journal-post": z.object({ ...base }).strict(),
  "journal-cancel": z.object({ ...base, reason: text.max(1000) }).strict(),
  reverse: z
    .object({ ...base, date: z.iso.date(), reason: text.max(1000) })
    .strict(),
  "period-close": z.object({ ...base, reason: text.max(1000) }).strict(),
  "period-reopen": z.object({ ...base, reason: text.max(1000) }).strict(),
  "period-decide": z
    .object({ ...base, approved: z.boolean(), reason: text.max(1000) })
    .strict(),
  "credit-limit": z
    .object({ ...base, customerId: id, limit: money, active: z.boolean() })
    .strict(),
  tax: z
    .object({
      ...base,
      productId: id.nullable(),
      code: text.max(40),
      version: z.number().int().positive(),
      rateBps: z.number().int().min(0).max(10000),
      inclusive: z.boolean(),
      startsAt: z.iso.datetime({ offset: true }),
      legalReference: text.max(500),
    })
    .strict(),
  campaign: z
    .object({
      ...base,
      name: text.max(120),
      version: z.number().int().positive(),
      priority: z.number().int().min(0).max(100000),
      stackGroup: text.max(40),
      stackable: z.boolean(),
      startsAt: z.iso.datetime({ offset: true }),
      endsAt: z.iso.datetime({ offset: true }),
      supersedesId: id.optional(),
      definition: campaignDefinition,
    })
    .strict(),
  "pricing-policy": z
    .object({
      ...base,
      maxAutoDiscountBps: z.number().int().min(0).max(10000),
      allowCouponStack: z.boolean(),
    })
    .strict(),
  "loyalty-policy": z
    .object({
      ...base,
      version: z.number().int().positive(),
      startsAt: z.iso.datetime({ offset: true }),
      spendPerPoint: money,
      redemptionValue: money,
      maxRedemptionBps: z.number().int().min(0).max(10000),
      expiryDays: z.number().int().min(1).max(3650),
      retentionDays: z.number().int().min(1).max(3650),
      tiers: z
        .array(
          z
            .object({
              name: text.max(60),
              minimumSpend: money,
              multiplier: z.number().int().min(1).max(10),
            })
            .strict(),
        )
        .min(1)
        .max(10),
    })
    .strict(),
  member: z
    .object({
      ...base,
      customerId: id,
      consent: z.boolean(),
      consentReference: text.max(200),
      legacyPoints: points.optional(),
    })
    .strict(),
  "loyalty-expire": z.object({ ...base, customerId: id }).strict(),
  anonymize: z
    .object({ ...base, customerId: id, reason: text.max(1000) })
    .strict(),
} as const;
export type FinanceCommand = keyof typeof financeCommands;
export const financeQuery = z
  .object({
    branchId: id,
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    q: z.string().max(100).default(""),
    page: z.coerce.number().int().min(1).max(10000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    customerId: id.optional(),
  })
  .strict();
export const financeRow = z.record(z.string(), z.unknown()),
  financeRows = z.array(financeRow),
  financePage = z.object({
    items: financeRows,
    total: z.number().int().nonnegative(),
  });
