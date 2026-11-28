import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type {
  z,
  grnCreateSchema,
  grnReceiveSchema,
  inventorySiteSchema,
  inventoryBinSchema,
  inventoryUnitSchema,
} from "@retail/validation";
import type { IdentityContext } from "../identity/types.js";
import type { Sql } from "../identity/store.js";
import { InventoryAccess } from "./access.js";
import { InventoryLedger, type Leg } from "./ledger.js";
import { convertQuantity, fixed } from "./math.js";
export interface Grn extends Record<string, unknown> {
  id: string;
  branch_id: string;
  created_by: string;
  state: string;
  supplier_reference: string;
}
@Injectable()
export class ReceivingService {
  constructor(
    @Inject(InventoryAccess) readonly access: InventoryAccess,
    @Inject(InventoryLedger) readonly ledger: InventoryLedger,
  ) {}
  async product(tx: Sql, p: IdentityContext, productId: string) {
    const [product] = await tx.query<{ id: string; unit: "each" | "kg" }>(
      "SELECT id,unit FROM retail.products WHERE id=$1 AND organization_id=$2 AND active=true",
      [productId, p.organizationId],
    );
    if (!product) throw new NotFoundException();
    return product;
  }
  async quantity(
    tx: Sql,
    p: IdentityContext,
    productId: string,
    quantity: string,
    unit: string,
  ) {
    const product = await this.product(tx, p, productId);
    let factor = "1";
    if (unit !== product.unit) {
      const [conversion] = await tx.query<{ factor: string }>(
        "SELECT factor::text FROM inventory.units WHERE product_id=$1 AND organization_id=$2 AND code=$3",
        [productId, p.organizationId, unit],
      );
      if (!conversion)
        throw new BadRequestException("Unit conversion is not configured");
      factor = conversion.factor;
    }
    try {
      return { base: convertQuantity(quantity, factor, product.unit), factor };
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : "Invalid quantity",
      );
    }
  }
  async get(p: IdentityContext, id: string, tx: Sql = this.access.auth.store) {
    const [header] = await tx.query<Grn>(
      "SELECT * FROM inventory.grns WHERE id=$1 AND organization_id=$2",
      [id, p.organizationId],
    );
    if (!header) throw new NotFoundException();
    await this.access.branch(tx, p, header.branch_id, [
      "warehouse.read",
      "inventory.read",
      "purchases.read",
      "purchases.manage",
    ]);
    const lines = await tx.query(
      'SELECT l.id,l.product_id AS "productId",p.sku,p.name,p.unit,l.entered_quantity::text AS "enteredQuantity",l.unit_code AS "unitCode",l.factor::text,l.approved_quantity::text AS quantity,l.received_quantity::text AS received,l.unit_cost::text AS "unitCost" FROM inventory.grn_lines l JOIN retail.products p ON p.id=l.product_id WHERE l.grn_id=$1 ORDER BY l.id',
      [id],
    );
    return {
      id: header.id,
      branchId: header.branch_id,
      state: header.state,
      createdBy: header.created_by,
      supplierReference: header.supplier_reference,
      lines,
    };
  }
  create(
    p: IdentityContext,
    input: z.infer<typeof grnCreateSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "grn.create",
      [input.branchId],
      "purchases.manage",
      input,
      async (tx) => {
        if (
          new Set(input.lines.map((l) => l.productId)).size !==
          input.lines.length
        )
          throw new BadRequestException(
            "One approved line per product is required",
          );
        await this.ledger.ensureBranch(tx, p.organizationId, input.branchId);
        const id = randomUUID();
        await tx.query(
          "INSERT INTO inventory.grns(id,organization_id,branch_id,supplier_reference,created_by) VALUES($1,$2,$3,$4,$5)",
          [
            id,
            p.organizationId,
            input.branchId,
            input.supplierReference,
            p.userId,
          ],
        );
        for (const line of input.lines) {
          const q = await this.quantity(
            tx,
            p,
            line.productId,
            line.quantity,
            line.unit,
          );
          await tx.query(
            "INSERT INTO inventory.grn_lines(organization_id,grn_id,product_id,entered_quantity,unit_code,factor,approved_quantity,unit_cost) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
            [
              p.organizationId,
              id,
              line.productId,
              line.quantity,
              line.unit,
              q.factor,
              q.base,
              line.unitCost,
            ],
          );
        }
        await this.access.audit(
          tx,
          p,
          input.branchId,
          "procurement.grn.created",
          id,
          requestId,
        );
        return { id, state: "draft" };
      },
    );
  }
  async approve(
    p: IdentityContext,
    id: string,
    event: string,
    requestId: string,
  ) {
    const doc = await this.get(p, id);
    return this.access.command(
      p,
      event,
      "grn.approve",
      [doc.branchId],
      "purchases.approve",
      { id },
      async (tx) => {
        const [grn] = await tx.query<Grn>(
          "SELECT * FROM inventory.grns WHERE id=$1 AND organization_id=$2 FOR UPDATE",
          [id, p.organizationId],
        );
        if (!grn || grn.state !== "draft")
          throw new ConflictException("Only a draft GRN can be approved");
        if (grn.created_by === p.userId)
          throw new ForbiddenException(
            "A different procurement approver is required",
          );
        await tx.query(
          "UPDATE inventory.grns SET state='approved',approved_by=$2,approved_at=now() WHERE id=$1",
          [id, p.userId],
        );
        await this.access.audit(
          tx,
          p,
          doc.branchId,
          "procurement.grn.approved",
          id,
          requestId,
        );
        return { id, state: "approved" };
      },
    );
  }
  async receive(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof grnReceiveSchema>,
    requestId: string,
  ) {
    const doc = await this.get(p, id);
    return this.access.command(
      p,
      input.sourceEvent,
      "grn.receive",
      [doc.branchId],
      "warehouse.transfers.create",
      { id, ...input },
      async (tx) => {
        const [grn] = await tx.query<Grn>(
          "SELECT * FROM inventory.grns WHERE id=$1 AND organization_id=$2 FOR UPDATE",
          [id, p.organizationId],
        );
        if (!grn || !["approved", "receiving"].includes(grn.state))
          throw new ConflictException(
            "An independently approved, open GRN is required",
          );
        const receiptId = randomUUID(),
          legs: Leg[] = [];
        const details: Record<string, unknown>[] = [];
        const lines = await tx.query<{
          id: string;
          product_id: string;
          unit_cost: string;
        }>(
          "SELECT id,product_id,unit_cost::text FROM inventory.grn_lines WHERE grn_id=$1",
          [id],
        );
        await this.ledger.lock(
          tx,
          p.organizationId,
          lines.map((l) => ({
            branchId: doc.branchId,
            productId: l.product_id,
          })),
        );
        for (const [index, item] of input.items.entries()) {
          const line = lines.find((l) => l.id === item.lineId);
          if (!line) throw new NotFoundException();
          const product = await this.product(tx, p, line.product_id);
          if (
            fixed(item.quantity, 3) <= 0n ||
            (product.unit === "each" && fixed(item.quantity, 3) % 1000n !== 0n)
          )
            throw new BadRequestException("Invalid received base quantity");
          const [bin] = await tx.query<{ kind: string; eligible: boolean }>(
            'SELECT b.kind,($4::date IS NULL OR $4::date>=(now() AT TIME ZONE br.timezone)::date) AND (NOT COALESCE(pp.expiry_required,false) OR $4::date IS NOT NULL) AS eligible FROM inventory.bins b JOIN public."Branch" br ON br.id=b.branch_id LEFT JOIN inventory.product_policies pp ON pp.product_id=$5 WHERE b.id=$1 AND b.organization_id=$2 AND b.branch_id=$3',
            [
              item.binId,
              p.organizationId,
              doc.branchId,
              item.expiresOn,
              line.product_id,
            ],
          );
          if (!bin || ["reserved", "transit"].includes(bin.kind))
            throw new BadRequestException("Invalid receiving location");
          if (bin.kind === "sellable" && !bin.eligible)
            throw new BadRequestException(
              "Expired or unverified perishable lots must enter quarantine",
            );
          const updated = await tx.query(
            "UPDATE inventory.grn_lines SET received_quantity=received_quantity+$2 WHERE id=$1 AND received_quantity+$2<=approved_quantity RETURNING id",
            [item.lineId, item.quantity],
          );
          if (!updated.length)
            throw new ConflictException(
              "Receipt exceeds the approved remaining GRN quantity",
            );
          let [lot] = await tx.query<{ id: string }>(
            "SELECT id FROM inventory.lots WHERE organization_id=$1 AND source_event=$2 AND product_id=$3 AND code=$4",
            [
              p.organizationId,
              input.sourceEvent,
              line.product_id,
              item.lotCode,
            ],
          );
          if (!lot) {
            const lotId = randomUUID();
            await tx.query(
              "INSERT INTO inventory.lots(id,organization_id,product_id,code,expires_on,unit_cost,provenance,source_event) VALUES($1,$2,$3,$4,$5,$6,'grn',$7)",
              [
                lotId,
                p.organizationId,
                line.product_id,
                item.lotCode,
                item.expiresOn,
                line.unit_cost,
                input.sourceEvent,
              ],
            );
            lot = { id: lotId };
          } else {
            const [same] = await tx.query(
              "SELECT id FROM inventory.lots WHERE id=$1 AND expires_on IS NOT DISTINCT FROM $2::date AND unit_cost=$3",
              [lot.id, item.expiresOn, line.unit_cost],
            );
            if (!same)
              throw new ConflictException(
                "One batch receipt cannot have conflicting expiry or cost",
              );
          }
          legs.push({
            branchId: doc.branchId,
            productId: line.product_id,
            binId: item.binId,
            lotId: lot.id,
            quantity: item.quantity,
            key: item.lineId + ":" + index,
          });
          details.push({
            ...item,
            lotId: lot.id,
            productId: line.product_id,
            unitCost: line.unit_cost,
          });
        }
        await this.ledger.post(
          tx,
          p,
          {
            kind: "grn",
            event: input.sourceEvent,
            reference: receiptId,
            reason: "Approved GRN " + grn.supplier_reference,
            requestId,
          },
          legs,
        );
        await tx.query(
          "INSERT INTO inventory.receipts(id,organization_id,grn_id,source_event,actor_id,details) VALUES($1,$2,$3,$4,$5,$6)",
          [
            receiptId,
            p.organizationId,
            id,
            input.sourceEvent,
            p.userId,
            JSON.stringify(details),
          ],
        );
        const remaining = await tx.query(
          "SELECT id FROM inventory.grn_lines WHERE grn_id=$1 AND received_quantity<approved_quantity LIMIT 1",
          [id],
        );
        const state = remaining.length ? "receiving" : "received";
        await tx.query("UPDATE inventory.grns SET state=$2 WHERE id=$1", [
          id,
          state,
        ]);
        await this.access.audit(
          tx,
          p,
          doc.branchId,
          "inventory.grn.received",
          receiptId,
          requestId,
        );
        return { id: receiptId, grnId: id, state };
      },
    );
  }
  configureSite(
    p: IdentityContext,
    input: z.infer<typeof inventorySiteSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "inventory.site",
      [input.branchId],
      "settings.manage",
      input,
      async (tx) => {
        await this.ledger.ensureBranch(tx, p.organizationId, input.branchId);
        await tx.query(
          "UPDATE inventory.sites SET is_warehouse=$2,picking_policy=$3 WHERE branch_id=$1",
          [input.branchId, input.isWarehouse, input.pickingPolicy],
        );
        await this.access.audit(
          tx,
          p,
          input.branchId,
          "inventory.site.configured",
          input.branchId,
          requestId,
        );
        return { id: input.branchId, configured: true };
      },
    );
  }
  configureBin(
    p: IdentityContext,
    input: z.infer<typeof inventoryBinSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "inventory.bin",
      [input.branchId],
      "settings.manage",
      input,
      async (tx) => {
        if (
          ["SALES", "PICKED", "IN_TRANSIT", "QUARANTINE", "DAMAGED"].includes(
            input.code.toUpperCase(),
          )
        )
          throw new BadRequestException("System bin codes are reserved");
        await this.ledger.ensureBranch(tx, p.organizationId, input.branchId);
        const id = randomUUID();
        await tx.query(
          "INSERT INTO inventory.bins(id,organization_id,branch_id,code,name,kind) VALUES($1,$2,$3,$4,$5,$6)",
          [
            id,
            p.organizationId,
            input.branchId,
            input.code,
            input.name,
            input.kind,
          ],
        );
        await this.access.audit(
          tx,
          p,
          input.branchId,
          "inventory.bin.created",
          id,
          requestId,
        );
        return { id };
      },
    );
  }
  configureUnit(
    p: IdentityContext,
    input: z.infer<typeof inventoryUnitSchema>,
    requestId: string,
  ) {
    if (!p.globalPermissions.includes("settings.manage"))
      throw new ForbiddenException(
        "Catalog unit policies require organization-wide authority",
      );
    return this.access.command(
      p,
      input.sourceEvent,
      "inventory.unit",
      [input.branchId],
      "settings.manage",
      input,
      async (tx) => {
        const product = await this.product(tx, p, input.productId);
        if (
          fixed(input.factor, 6) <= 0n ||
          (input.code === product.unit && fixed(input.factor, 6) !== 1000000n)
        )
          throw new BadRequestException();
        await tx.query(
          "INSERT INTO inventory.units(organization_id,product_id,code,factor) VALUES($1,$2,$3,$4) ON CONFLICT(product_id,code) DO UPDATE SET factor=excluded.factor",
          [p.organizationId, input.productId, input.code, input.factor],
        );
        await tx.query(
          "INSERT INTO inventory.product_policies(product_id,organization_id,expiry_required) VALUES($1,$2,$3) ON CONFLICT(product_id) DO UPDATE SET expiry_required=excluded.expiry_required",
          [input.productId, p.organizationId, input.expiryRequired],
        );
        await this.access.audit(
          tx,
          p,
          input.branchId,
          "inventory.product_policy.updated",
          input.productId,
          requestId,
        );
        return { id: input.productId, configured: true };
      },
    );
  }
}
