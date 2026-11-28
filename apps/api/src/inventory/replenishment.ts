import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { z, reorderSchema, replenishSchema } from "@retail/validation";
import type { IdentityContext } from "../identity/types.js";
import { InventoryAccess } from "./access.js";
import { fixed, decimal } from "./math.js";
@Injectable()
export class ReplenishmentService {
  constructor(@Inject(InventoryAccess) readonly access: InventoryAccess) {}
  rule(
    p: IdentityContext,
    input: z.infer<typeof reorderSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "reorder.configure",
      [input.branchId],
      "inventory.adjust",
      input,
      async (tx) => {
        if (
          input.branchId === input.sourceBranch ||
          fixed(input.target, 3) <= fixed(input.minimum, 3)
        )
          throw new BadRequestException(
            "Target must exceed minimum and source must differ",
          );
        const [source] = await tx.query(
          'SELECT id FROM public."Branch" WHERE id=$1 AND "organizationId"=$2 AND active=true',
          [input.sourceBranch, p.organizationId],
        );
        const [product] = await tx.query<{ unit: string }>(
          "SELECT unit FROM retail.products WHERE id=$1 AND organization_id=$2",
          [input.productId, p.organizationId],
        );
        if (!source || !product) throw new NotFoundException();
        if (
          product.unit === "each" &&
          (fixed(input.minimum, 3) % 1000n !== 0n ||
            fixed(input.target, 3) % 1000n !== 0n)
        )
          throw new BadRequestException();
        const [rule] = await tx.query<{ id: string }>(
          "INSERT INTO inventory.reorder_rules(organization_id,branch_id,product_id,minimum,target,source_branch) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(branch_id,product_id) DO UPDATE SET minimum=excluded.minimum,target=excluded.target,source_branch=excluded.source_branch RETURNING id",
          [
            p.organizationId,
            input.branchId,
            input.productId,
            input.minimum,
            input.target,
            input.sourceBranch,
          ],
        );
        await this.access.audit(
          tx,
          p,
          input.branchId,
          "inventory.reorder.configured",
          rule?.id ?? input.productId,
          requestId,
        );
        return { id: rule?.id, configured: true };
      },
    );
  }
  request(
    p: IdentityContext,
    input: z.infer<typeof replenishSchema>,
    requestId: string,
  ) {
    return this.access.command(
      p,
      input.sourceEvent,
      "replenishment.request",
      [input.branchId],
      "warehouse.transfers.create",
      input,
      async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          "replenishment:" +
            p.organizationId +
            ":" +
            input.branchId +
            ":" +
            input.productId,
        ]);
        const [existing] = await tx.query<{ id: string; quantity: string }>(
          "SELECT id,quantity::text FROM inventory.replenishments WHERE organization_id=$1 AND branch_id=$2 AND product_id=$3 AND state='requested'",
          [p.organizationId, input.branchId, input.productId],
        );
        if (existing)
          return { ...existing, state: "requested", existing: true };
        const [rule] = await tx.query<{
          minimum: string;
          target: string;
          available: string;
          source_branch: string;
        }>(
          "SELECT r.minimum::text,r.target::text,r.source_branch,COALESCE(a.quantity,0)::text AS available FROM inventory.reorder_rules r LEFT JOIN inventory.availability a ON a.branch_id=r.branch_id AND a.product_id=r.product_id WHERE r.organization_id=$1 AND r.branch_id=$2 AND r.product_id=$3",
          [p.organizationId, input.branchId, input.productId],
        );
        if (!rule || fixed(rule.available, 3) > fixed(rule.minimum, 3))
          throw new BadRequestException(
            "No low-stock reorder rule is currently triggered",
          );
        const quantity = decimal(
            fixed(rule.target, 3) - fixed(rule.available, 3),
            3,
          ),
          id = randomUUID();
        await tx.query(
          "INSERT INTO inventory.replenishments(id,organization_id,branch_id,source_branch,product_id,quantity,requested_by) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            id,
            p.organizationId,
            input.branchId,
            rule.source_branch,
            input.productId,
            quantity,
            p.userId,
          ],
        );
        await this.access.audit(
          tx,
          p,
          input.branchId,
          "inventory.replenishment.requested",
          id,
          requestId,
        );
        return { id, state: "requested", quantity };
      },
    );
  }
}
