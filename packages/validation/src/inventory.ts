import { z } from "zod";
export const inventoryErrorMessages = {
  INVENTORY_GRN_REQUIRED:
    "Unapproved stock receipts are retired. Receive against an independently approved GRN in the warehouse workflow.",
  INVENTORY_STALE_SNAPSHOT:
    "Stock moved after this snapshot. Retain the discrepancy and create a fresh count or adjustment.",
  INVENTORY_STOCK_UNAVAILABLE:
    "Insufficient eligible lot stock. Reserved, damaged, expired and quarantined quantities cannot be picked.",
} as const;
const id = z.uuid(),
  qty = z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,3})?$/),
  signed = z.string().regex(/^-?(0|[1-9]\d{0,11})(\.\d{1,3})?$/),
  cost = z.string().regex(/^(0|[1-9]\d{0,10})(\.\d{1,4})?$/),
  reason = z.string().trim().min(3).max(300),
  event = { sourceEvent: id };
export const inventoryQuerySchema = z
  .object({
    branchId: id,
    productId: id.optional(),
    binId: id.optional(),
    q: z.string().trim().max(100).default(""),
    cursor: id.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    days: z.coerce.number().int().min(0).max(365).default(30),
  })
  .strict();
export const inventoryBinSchema = z
  .object({
    branchId: id,
    code: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    name: z.string().trim().min(1).max(120),
    kind: z.enum(["sellable", "quarantine", "damaged"]),
    ...event,
  })
  .strict();
export const inventorySiteSchema = z
  .object({
    branchId: id,
    isWarehouse: z.boolean(),
    pickingPolicy: z.enum(["FIFO", "FEFO"]),
    ...event,
  })
  .strict();
export const inventoryUnitSchema = z
  .object({
    branchId: id,
    productId: id,
    code: z.string().trim().min(1).max(32),
    factor: z.string().regex(/^(0|[1-9]\d{0,10})(\.\d{1,6})?$/),
    expiryRequired: z.boolean(),
    ...event,
  })
  .strict();
export const grnCreateSchema = z
  .object({
    branchId: id,
    supplierReference: z.string().trim().min(1).max(150),
    lines: z
      .array(
        z
          .object({
            productId: id,
            quantity: qty,
            unit: z.string().trim().min(1).max(32),
            unitCost: cost,
          })
          .strict(),
      )
      .min(1)
      .max(200),
    ...event,
  })
  .strict();
export const inventoryEventSchema = z.object({ ...event }).strict();
export const grnReceiveSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            lineId: id,
            quantity: qty,
            lotCode: z.string().trim().min(1).max(100),
            expiresOn: z.iso.date().nullable(),
            binId: id,
          })
          .strict(),
      )
      .min(1)
      .max(300),
    ...event,
  })
  .strict();
export const transferCreateSchema = z
  .object({
    sourceBranch: id,
    destinationBranch: id,
    reason,
    lines: z
      .array(
        z
          .object({
            productId: id,
            quantity: qty,
            unit: z.string().trim().min(1).max(32),
          })
          .strict(),
      )
      .min(1)
      .max(200),
    replenishmentId: id.optional(),
    ...event,
  })
  .strict();
export const transferPickSchema = z
  .object({
    items: z
      .array(z.object({ lineId: id, quantity: qty }).strict())
      .min(1)
      .max(200),
    note: z.string().trim().max(300).default(""),
    ...event,
  })
  .strict();
export const transferReceiveSchema = z
  .object({
    binId: id,
    items: z
      .array(z.object({ allocationId: id, good: qty, hold: qty }).strict())
      .min(1)
      .max(300),
    note: reason,
    ...event,
  })
  .strict();
export const inventoryMoveSchema = z
  .object({
    branchId: id,
    positionId: id,
    quantity: qty,
    reason,
    kind: z.enum(["damage", "quarantine"]),
    ...event,
  })
  .strict();
export const inventorySweepSchema = z
  .object({ branchId: id, productId: id.optional(), ...event })
  .strict();
export const countCreateSchema = z
  .object({
    branchId: id,
    binId: id,
    kind: z.enum(["physical", "cycle"]),
    productIds: z.array(id).max(200).default([]),
    reason,
    ...event,
  })
  .strict();
export const countCaptureSchema = z
  .object({
    items: z
      .array(z.object({ lineId: id, quantity: qty }).strict())
      .min(1)
      .max(1000),
    ...event,
  })
  .strict();
export const inventoryPostSchema = z
  .object({ approvalId: id, ...event })
  .strict();
export const adjustmentCreateSchema = z
  .object({
    branchId: id,
    kind: z.enum(["adjustment", "writeoff", "release"]),
    reason,
    items: z
      .array(
        z
          .object({
            positionId: id,
            quantity: signed,
            destinationBinId: id.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(200),
    ...event,
  })
  .strict();
export const transferLossSchema = z.object({ reason, ...event }).strict();
export const inventoryFoundSchema = z
  .object({
    branchId: id,
    productId: id,
    quantity: qty,
    lotCode: z.string().trim().min(1).max(100),
    expiresOn: z.iso.date().nullable(),
    unitCost: cost.nullable(),
    reason,
    ...event,
  })
  .strict();
export const reorderSchema = z
  .object({
    branchId: id,
    productId: id,
    minimum: qty,
    target: qty,
    sourceBranch: id,
    ...event,
  })
  .strict();
export const replenishSchema = z
  .object({ branchId: id, productId: id, ...event })
  .strict();
export const inventoryBranchSchema = z.object({
  id,
  name: z.string(),
  code: z.string(),
  isWarehouse: z.boolean(),
  pickingPolicy: z.enum(["FIFO", "FEFO"]),
});
export const inventoryBranchesSchema = z.array(inventoryBranchSchema);
export const inventoryProductSchema = z.object({
  id,
  sku: z.string(),
  name: z.string(),
  unit: z.enum(["each", "kg"]),
  expiryRequired: z.boolean(),
});
export const inventoryProductsSchema = z.array(inventoryProductSchema);
export const inventoryBinsSchema = z.array(
  z.object({ id, code: z.string(), name: z.string(), kind: z.string() }),
);
export const stockRowSchema = z.object({
  id,
  productId: id,
  binId: id,
  lotId: id,
  sku: z.string(),
  name: z.string(),
  unit: z.string(),
  binCode: z.string(),
  kind: z.string(),
  lotCode: z.string(),
  expiresOn: z.string().nullable(),
  unitCost: z.string().nullable(),
  quantity: z.string(),
  available: z.string(),
  value: z.string().nullable(),
  revision: z.string(),
  provenance: z.string(),
});
export const stockPageSchema = z.object({
  items: z.array(stockRowSchema),
  next: id.nullable(),
});
export const movementRowSchema = z.object({
  id,
  productId: id,
  binId: id,
  lotId: id,
  sku: z.string(),
  name: z.string(),
  binCode: z.string(),
  lotCode: z.string(),
  kind: z.string(),
  quantity: z.string(),
  unitCost: z.string().nullable(),
  referenceId: id,
  sourceEvent: id,
  reason: z.string(),
  occurredAt: z.string(),
  actorId: id.nullable(),
});
export const movementPageSchema = z.object({
  items: z.array(movementRowSchema),
  next: id.nullable(),
});
const row = z.record(z.string(), z.unknown());
export const inventoryRowsSchema = z.array(row);
export const inventoryResultSchema = row;
export const inventoryDocumentSchema = z.object({
  id,
  state: z.string(),
  branchId: id.optional(),
  sourceBranch: id.optional(),
  destinationBranch: id.optional(),
  reason: z.string().optional(),
  supplierReference: z.string().optional(),
  createdBy: id.optional(),
  requestedBy: id.optional(),
  lines: z.array(row),
  allocations: z.array(row).optional(),
});
export const inventoryDashboardSchema = z.object({
  available: z.string(),
  physical: z.string(),
  reserved: z.string(),
  inTransit: z.string(),
  held: z.string(),
  knownValue: z.string(),
  unknownCostQuantity: z.string(),
  expiredLots: z.string(),
  lowStock: z.string(),
  openTransfers: z.string(),
});
export const inventoryCommandSchemas = {
  bins: inventoryBinSchema,
  sites: inventorySiteSchema,
  units: inventoryUnitSchema,
  grns: grnCreateSchema,
  "grn-approve": inventoryEventSchema,
  "grn-receive": grnReceiveSchema,
  transfers: transferCreateSchema,
  "transfer-approve": inventoryEventSchema,
  "transfer-cancel": inventoryEventSchema,
  "transfer-pick": transferPickSchema,
  "transfer-dispatch": inventoryEventSchema,
  "transfer-receive": transferReceiveSchema,
  "transfer-loss": transferLossSchema,
  damage: inventoryMoveSchema,
  expiry: inventorySweepSchema,
  counts: countCreateSchema,
  "count-capture": countCaptureSchema,
  "count-submit": inventoryEventSchema,
  "count-cancel": inventoryEventSchema,
  "count-approval": inventoryEventSchema,
  "count-post": inventoryPostSchema,
  adjustments: adjustmentCreateSchema,
  found: inventoryFoundSchema,
  "adjustment-approval": inventoryEventSchema,
  "adjustment-post": inventoryPostSchema,
  reorder: reorderSchema,
  replenishments: replenishSchema,
} as const;
export type InventoryCommand = keyof typeof inventoryCommandSchemas;
