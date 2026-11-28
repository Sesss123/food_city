import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  ForbiddenException,
} from "@nestjs/common";
import { procurementCommands as schemas, type z } from "@retail/validation";
import type { IdentityContext } from "../identity/types.js";
import { ProcurementBase } from "./base.js";
import { fixed } from "./math.js";
@Injectable()
export class Suppliers {
  constructor(@Inject(ProcurementBase) readonly b: ProcurementBase) {}
  supplier(
    p: IdentityContext,
    input: z.infer<typeof schemas.supplier>,
    request: string,
    id?: string,
  ) {
    if (!p.globalPermissions.includes("purchases.manage"))
      throw new ForbiddenException(
        "Supplier profiles require organization-wide procurement authority",
      );
    return this.b.access.command(
      p,
      input.sourceEvent,
      "supplier.save",
      [input.branchId],
      "purchases.manage",
      { ...(id ? { id } : {}), ...input },
      async (tx) => {
        await this.b.global(tx, p, "purchases.manage");
        const supplierId = id ?? this.b.uuid();
        if (id) {
          const [old] = await tx.query(
            "SELECT * FROM procurement.suppliers WHERE id=$1 AND organization_id=$2 FOR UPDATE",
            [id, p.organizationId],
          );
          if (!old) throw new NotFoundException();
          if (old.version !== input.version)
            throw new ConflictException("Supplier profile revision changed");
          await tx.query(
            "INSERT INTO procurement.supplier_history(supplier_id,actor_id,snapshot) VALUES($1,$2,$3)",
            [id, p.userId, old],
          );
          await tx.query(
            "UPDATE procurement.suppliers SET name=$2,address=$3,tax_reference=$4,payment_days=$5,active=$6,version=version+1 WHERE id=$1",
            [
              id,
              input.name,
              input.address,
              input.taxReference,
              input.paymentDays,
              input.active,
            ],
          );
          if (old.code !== input.code)
            throw new BadRequestException("Supplier code is immutable");
        } else
          await tx.query(
            "INSERT INTO procurement.suppliers(id,organization_id,code,name,address,tax_reference,payment_days,active) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
            [
              supplierId,
              p.organizationId,
              input.code,
              input.name,
              input.address,
              input.taxReference,
              input.paymentDays,
              input.active,
            ],
          );
        await this.b.access.audit(
          tx,
          p,
          input.branchId,
          "procurement.supplier.saved",
          supplierId,
          request,
        );
        return { id: supplierId };
      },
    );
  }
  contact(
    p: IdentityContext,
    input: z.infer<typeof schemas.contact>,
    request: string,
  ) {
    if (!p.globalPermissions.includes("purchases.manage"))
      throw new ForbiddenException();
    return this.b.access.command(
      p,
      input.sourceEvent,
      "supplier.contact",
      [input.branchId],
      "purchases.manage",
      input,
      async (tx) => {
        await this.b.global(tx, p, "purchases.manage");
        const id = this.b.uuid();
        await tx.query(
          "INSERT INTO procurement.contacts(id,organization_id,supplier_id,name,email,phone,position) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            id,
            p.organizationId,
            input.supplierId,
            input.name,
            input.email,
            input.phone,
            input.position,
          ],
        );
        await this.b.access.audit(
          tx,
          p,
          input.branchId,
          "procurement.contact.added",
          id,
          request,
        );
        return { id };
      },
    );
  }
  agreement(
    p: IdentityContext,
    input: z.infer<typeof schemas.agreement>,
    request: string,
  ) {
    return this.b.access.command(
      p,
      input.sourceEvent,
      "supplier.agreement",
      [input.branchId],
      "purchases.manage",
      input,
      async (tx) => {
        if (!p.globalPermissions.includes("purchases.manage"))
          throw new ForbiddenException();
        await this.b.global(tx, p, "purchases.manage");
        if (
          input.endsOn < input.startsOn ||
          fixed(input.minimumQuantity, 3) <= 0n
        )
          throw new BadRequestException();
        await this.b.lockSupplier(tx, p.organizationId, input.supplierId);
        await this.b.receiving.quantity(
          tx,
          p,
          input.productId,
          input.minimumQuantity,
          (await this.b.receiving.product(tx, p, input.productId)).unit,
        );
        const id = this.b.uuid();
        await tx.query(
          "INSERT INTO procurement.agreements(id,organization_id,supplier_id,product_id,supplier_sku,unit_cost,minimum_quantity,starts_on,ends_on,lead_days,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
          [
            id,
            p.organizationId,
            input.supplierId,
            input.productId,
            input.supplierSku,
            input.unitCost,
            input.minimumQuantity,
            input.startsOn,
            input.endsOn,
            input.leadDays,
            p.userId,
          ],
        );
        await this.b.access.audit(
          tx,
          p,
          input.branchId,
          "procurement.price.agreed",
          id,
          request,
        );
        return { id };
      },
    );
  }
  policy(
    p: IdentityContext,
    input: z.infer<typeof schemas.policy>,
    request: string,
  ) {
    return this.b.access.command(
      p,
      input.sourceEvent,
      "procurement.policy",
      [input.branchId],
      "settings.manage",
      input,
      async (tx) => {
        if (!input.steps.some((step) => fixed(step.minimum) === 0n))
          throw new BadRequestException(
            "An explicit base approval level is required",
          );
        await tx.query(
          "INSERT INTO procurement.policies(branch_id,organization_id,steps,quantity_tolerance_bps) VALUES($1,$2,$3,$4) ON CONFLICT(branch_id) DO UPDATE SET steps=excluded.steps,quantity_tolerance_bps=excluded.quantity_tolerance_bps",
          [
            input.branchId,
            p.organizationId,
            JSON.stringify(input.steps),
            input.quantityToleranceBps,
          ],
        );
        await this.b.access.audit(
          tx,
          p,
          input.branchId,
          "procurement.policy.configured",
          input.branchId,
          request,
        );
        return { id: input.branchId };
      },
    );
  }
}
