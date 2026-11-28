import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from "@nestjs/common";
import { procurementCommands as schemas, type z } from "@retail/validation";
import type { IdentityContext } from "../identity/types.js";
import { ProcurementBase } from "./base.js";
import { fixed, decimal, lineAmount, withinTolerance } from "./math.js";
@Injectable()
export class PurchasingDocuments {
  constructor(@Inject(ProcurementBase) readonly b: ProcurementBase) {}
  async create(
    p: IdentityContext,
    input: z.infer<typeof schemas.create>,
    request: string,
  ) {
    const permission = ["invoice", "credit", "payment"].includes(input.kind)
      ? "finance.post"
      : "purchases.manage";
    return this.b.access.command(
      p,
      input.sourceEvent,
      "procurement.create",
      [input.branchId],
      permission,
      input,
      async (tx) => {
        const [supplier] = await tx.query<{ payment_days: number }>(
          "SELECT payment_days FROM procurement.suppliers WHERE id=$1 AND organization_id=$2 AND active=true",
          [input.supplierId, p.organizationId],
        );
        if (!supplier)
          throw new BadRequestException("Active supplier required");
        const parent = input.parentId
          ? await this.b.doc(p, input.parentId, tx, true)
          : null;
        if (
          input.kind !== "requisition" &&
          (!parent ||
            parent.supplier_id !== input.supplierId ||
            parent.branch_id !== input.branchId)
        )
          throw new BadRequestException("Matching parent document required");
        if (
          input.kind === "order" &&
          (parent?.kind !== "requisition" || parent.state !== "approved")
        )
          throw new ConflictException("Approved requisition required");
        if (
          ["invoice", "return"].includes(input.kind) &&
          (parent?.kind !== "order" || parent.state !== "approved")
        )
          throw new ConflictException("Approved purchase order required");
        if (
          ["credit", "payment"].includes(input.kind) &&
          (parent?.kind !== "invoice" || parent.state !== "posted")
        )
          throw new ConflictException("Posted invoice required");
        if (input.kind === "payment") {
          if (input.lines.length || !input.amount || fixed(input.amount) <= 0n)
            throw new BadRequestException(
              "Payment needs a positive amount and no product lines",
            );
          await this.b.payable(tx, p, parent!.id);
        } else if (!input.lines.length || input.amount !== undefined)
          throw new BadRequestException(
            "Product lines required; server calculates total",
          );
        if (
          new Set(input.lines.map((l) => l.orderLineId ?? l.productId)).size !==
          input.lines.length
        )
          throw new BadRequestException("Duplicate lines are not allowed");
        let old = null;
        if (input.revisionOf) {
          old = await this.b.doc(p, input.revisionOf, tx, true);
          if (
            old.kind !== input.kind ||
            old.supplier_id !== input.supplierId ||
            old.branch_id !== input.branchId ||
            !["approved", "rejected", "canceled"].includes(old.state) ||
            !["order", "requisition"].includes(old.kind)
          )
            throw new ConflictException("Document cannot be revised");
          const used = await tx.query(
            "SELECT id FROM procurement.deliveries WHERE order_id=$1 UNION ALL SELECT id FROM procurement.documents WHERE parent_id=$1 AND state NOT IN ('canceled','rejected')",
            [old.id],
          );
          if (used.length)
            throw new ConflictException(
              "Received or consumed documents require supplemental documents, not replacement",
            );
          if (old.state === "approved")
            await this.b.state(tx, old.id, "superseded");
        }
        const parentLines = parent ? await this.b.lines(tx, parent.id) : [],
          lineSnapshots: {
            id: string;
            input: z.infer<typeof schemas.create>["lines"][number];
            total: string;
          }[] = [];
        let total = 0n;
        for (const line of input.lines) {
          const product = await this.b.receiving.product(tx, p, line.productId);
          await this.b.receiving.quantity(
            tx,
            p,
            line.productId,
            line.quantity,
            product.unit,
          );
          if (parent) {
            const original = parentLines.find(
              (l) =>
                l.id === line.orderLineId && l.product_id === line.productId,
            );
            if (!original)
              throw new BadRequestException("Line does not belong to parent");
            if (["order", "credit"].includes(input.kind)) {
              const [used] = await tx.query<{ q: string }>(
                "SELECT COALESCE(sum(l.quantity),0)::text AS q FROM procurement.lines l JOIN procurement.documents d ON d.id=l.document_id WHERE l.order_line_id=$1 AND d.kind=$2 AND d.state NOT IN ('canceled','rejected','superseded')",
                [original.id, input.kind],
              );
              if (
                fixed(used?.q ?? "0", 3) + fixed(line.quantity, 3) >
                fixed(original.quantity, 3)
              )
                throw new ConflictException(
                  "Quantity exceeds unallocated parent quantity",
                );
            }
            if (
              input.kind === "credit" &&
              (fixed(line.unitCost) > fixed(original.unit_cost) ||
                line.taxBps !== original.tax_bps)
            )
              throw new BadRequestException(
                "Credit exceeds original price/tax snapshot",
              );
            if (input.kind === "return") {
              if (!line.positionId)
                throw new BadRequestException(
                  "Return needs actual lot position",
                );
              const [position] = await tx.query<{
                unit_cost: string;
                received: string;
              }>(
                "SELECT l.unit_cost::text,g.received_quantity::text AS received FROM inventory.positions p JOIN inventory.lots l ON l.id=p.lot_id JOIN inventory.receipts r ON r.source_event=l.source_event JOIN procurement.deliveries d ON d.grn_id=r.grn_id JOIN procurement.delivery_lines dl ON dl.delivery_id=d.id JOIN inventory.grn_lines g ON g.id=dl.grn_line_id WHERE p.id=$1 AND p.organization_id=$2 AND p.branch_id=$3 AND p.product_id=$4 AND dl.order_line_id=$5 AND g.product_id=p.product_id LIMIT 1",
                [
                  line.positionId,
                  p.organizationId,
                  input.branchId,
                  line.productId,
                  original.id,
                ],
              );
              if (
                !position ||
                fixed(line.unitCost) !== fixed(position.unit_cost) ||
                line.taxBps !== original.tax_bps
              )
                throw new BadRequestException(
                  "Return must use received lot cost and original tax",
                );
            }
          }
          if (line.agreementId) {
            const [agreement] = await tx.query(
              "SELECT id FROM procurement.agreements WHERE id=$1 AND organization_id=$2 AND supplier_id=$3 AND product_id=$4 AND unit_cost=$5 AND minimum_quantity<=$6 AND current_date BETWEEN starts_on AND ends_on",
              [
                line.agreementId,
                p.organizationId,
                input.supplierId,
                line.productId,
                line.unitCost,
                line.quantity,
              ],
            );
            if (!agreement)
              throw new BadRequestException(
                "Selected agreement is not valid for these terms",
              );
          }
          const amount = lineAmount(line.quantity, line.unitCost, line.taxBps);
          total += fixed(amount);
          lineSnapshots.push({ id: this.b.uuid(), input: line, total: amount });
        }
        if (input.kind === "payment") total = fixed(input.amount!);
        if (total <= 0n)
          throw new BadRequestException("Document amount must be positive");
        const id = this.b.uuid();
        await tx.query(
          "INSERT INTO procurement.documents(id,organization_id,branch_id,supplier_id,kind,reference,reason,parent_id,revision_of,due_on,expected_on,created_by,total,terms_days,supplier_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,(SELECT jsonb_build_object('code',code,'name',name,'address',address,'taxReference',tax_reference) FROM procurement.suppliers WHERE id=$4))",
          [
            id,
            p.organizationId,
            input.branchId,
            input.supplierId,
            input.kind,
            input.reference,
            input.reason,
            input.parentId ?? null,
            input.revisionOf ?? null,
            input.dueOn,
            input.expectedOn,
            p.userId,
            decimal(total),
            supplier.payment_days,
          ],
        );
        for (const row of lineSnapshots) {
          const l = row.input;
          await tx.query(
            "INSERT INTO procurement.lines(id,organization_id,document_id,product_id,quantity,unit_cost,tax_bps,total,order_line_id,position_id,agreement_id,sku,name,unit) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,(SELECT sku FROM retail.products WHERE id=$4),(SELECT name FROM retail.products WHERE id=$4),(SELECT unit FROM retail.products WHERE id=$4))",
            [
              row.id,
              p.organizationId,
              id,
              l.productId,
              l.quantity,
              l.unitCost,
              l.taxBps,
              row.total,
              l.orderLineId ?? null,
              l.positionId ?? null,
              l.agreementId ?? null,
            ],
          );
        }
        const doc = await this.b.doc(p, id, tx);
        await this.b.event(
          tx,
          p,
          doc,
          "document.created",
          input.reason,
          request,
          { revisionOf: input.revisionOf ?? null },
        );
        if (old)
          await this.b.event(
            tx,
            p,
            old,
            "document.revised",
            input.reason,
            request,
            { revision: id },
          );
        return { id, state: "draft" };
      },
    );
  }
  async submit(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof schemas.submit>,
    request: string,
  ) {
    const doc = await this.b.doc(p, id),
      permission = ["invoice", "credit", "payment"].includes(doc.kind)
        ? "finance.post"
        : "purchases.manage";
    return this.b.access.command(
      p,
      input.sourceEvent,
      "procurement.submit",
      [doc.branch_id],
      permission,
      { id, ...input },
      async (tx) => {
        const current = await this.b.doc(p, id, tx, true);
        if (
          input.branchId !== current.branch_id ||
          current.state !== "draft" ||
          current.created_by !== p.userId ||
          current.kind === "invoice"
        )
          throw new ConflictException(
            "Only creator may submit a draft; invoices use matching",
          );
        const [policy] = await tx.query<{
          steps: { minimum: string; permission: string }[];
          quantity_tolerance_bps: number;
        }>(
          "SELECT steps,quantity_tolerance_bps FROM procurement.policies WHERE branch_id=$1",
          [current.branch_id],
        );
        if (!policy)
          throw new ConflictException(
            "Configure explicit purchasing approval policy first",
          );
        const steps =
          current.kind === "payment"
            ? ["finance.payments.authorize"]
            : current.kind === "credit"
              ? ["finance.post"]
              : policy.steps
                  .filter((s) => fixed(s.minimum) <= fixed(current.total))
                  .map((s) => s.permission);
        if (!steps.length)
          throw new ConflictException("No applicable approval level");
        await tx.query(
          "UPDATE procurement.documents SET state='pending',approval_steps=$2,tolerance_bps=$3,updated_at=now() WHERE id=$1",
          [id, JSON.stringify(steps), policy.quantity_tolerance_bps],
        );
        await this.b.event(
          tx,
          p,
          current,
          "approval.pending",
          "Document policy frozen",
          request,
          { steps },
        );
        return { id, state: "pending" };
      },
    );
  }
  async decide(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof schemas.decide>,
    request: string,
  ) {
    const doc = await this.b.doc(p, id),
      next = await this.b.pendingPermission(this.b.access.auth.store, doc);
    if (!next.permission) throw new ConflictException("No pending approval");
    return this.b.access.command(
      p,
      input.sourceEvent,
      "procurement.decide",
      [doc.branch_id],
      next.permission,
      { id, ...input },
      async (tx) => {
        const current = await this.b.doc(p, id, tx, true),
          level = await this.b.pendingPermission(tx, current);
        if (
          input.branchId !== current.branch_id ||
          current.state !== "pending" ||
          level.permission !== next.permission ||
          current.created_by === p.userId
        )
          throw new ForbiddenException(
            "Independent current-level approver required",
          );
        if (current.kind === "payment") {
          const payable = await this.b.payable(tx, p, current.parent_id!);
          const procurementDecision = await tx.query(
            "SELECT a.id FROM procurement.decisions a JOIN procurement.documents i ON i.parent_id=a.document_id WHERE i.id=$1 AND a.actor_id=$2 AND a.approved=true",
            [current.parent_id, p.userId],
          );
          if (procurementDecision.length)
            throw new ForbiddenException(
              "Procurement approver cannot authorize this invoice payment",
            );
          if (
            [payable.authorized_by, payable.invoice_creator].includes(p.userId)
          )
            throw new ForbiddenException(
              "Payment approval is separate from invoice preparation/posting",
            );
        }
        await tx.query(
          "INSERT INTO procurement.decisions(organization_id,document_id,step,actor_id,approved,note) VALUES($1,$2,$3,$4,$5,$6)",
          [
            p.organizationId,
            id,
            level.step,
            p.userId,
            input.approved,
            input.note,
          ],
        );
        const state = !input.approved
          ? "rejected"
          : level.step + 1 === current.approval_steps.length
            ? "approved"
            : "pending";
        await this.b.state(tx, id, state);
        await this.b.event(
          tx,
          p,
          current,
          "approval.decided",
          input.note,
          request,
          { step: level.step, approved: input.approved },
        );
        return { id, state };
      },
    );
  }
  async cancel(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof schemas.cancel>,
    request: string,
  ) {
    const doc = await this.b.doc(p, id);
    return this.b.access.command(
      p,
      input.sourceEvent,
      "procurement.cancel",
      [doc.branch_id],
      doc.kind === "payment" && doc.state === "approved"
        ? "finance.payments.authorize"
        : ["invoice", "credit", "payment"].includes(doc.kind)
          ? "finance.post"
          : doc.state === "approved"
            ? (doc.approval_steps.at(-1) ?? "purchases.approve")
            : "purchases.manage",
      { id, ...input },
      async (tx) => {
        const current = await this.b.doc(p, id, tx, true);
        if (
          input.branchId !== current.branch_id ||
          !["draft", "pending", "approved", "disputed"].includes(current.state)
        )
          throw new ConflictException(
            "Posted/settled documents cannot be canceled",
          );
        if (current.state === "approved") {
          if (current.created_by === p.userId)
            throw new ForbiddenException(
              "Approved cancellation requires different authority",
            );
        }
        const children = await tx.query(
          "SELECT id FROM procurement.documents WHERE parent_id=$1 AND state NOT IN ('rejected','canceled','superseded') UNION ALL SELECT d.id FROM procurement.deliveries d JOIN inventory.grns g ON g.id=d.grn_id WHERE d.order_id=$1 AND g.state<>'canceled'",
          [id],
        );
        if (children.length)
          throw new ConflictException(
            "Downstream commitments require reconciliation and supplemental documents",
          );
        await this.b.state(tx, id, "canceled");
        await this.b.event(
          tx,
          p,
          current,
          "document.canceled",
          input.reason,
          request,
        );
        return { id, state: "canceled" };
      },
    );
  }
  async closeDelivery(
    p: IdentityContext,
    id: string,
    input: z.infer<(typeof schemas)["delivery-close"]>,
    request: string,
  ) {
    const doc = await this.b.doc(p, id);
    return this.b.access.command(
      p,
      input.sourceEvent,
      "delivery.close",
      [doc.branch_id],
      "purchases.approve",
      { id, ...input },
      async (tx) => {
        const current = await this.b.doc(p, id, tx, true);
        if (
          input.branchId !== current.branch_id ||
          current.kind !== "order" ||
          current.state !== "approved" ||
          current.created_by === p.userId
        )
          throw new ForbiddenException();
        const [grn] = await tx.query<{ state: string; received: string }>(
          "SELECT g.state,(SELECT COALESCE(sum(received_quantity),0)::text FROM inventory.grn_lines WHERE grn_id=g.id) AS received FROM procurement.deliveries d JOIN inventory.grns g ON g.id=d.grn_id WHERE d.order_id=$1 AND d.grn_id=$2 FOR UPDATE OF g",
          [id, input.grnId],
        );
        if (!grn || !["approved", "receiving"].includes(grn.state))
          throw new ConflictException("Only open deliveries can be reconciled");
        const state = fixed(grn.received, 3) === 0n ? "canceled" : "received";
        await tx.query("UPDATE inventory.grns SET state=$2 WHERE id=$1", [
          input.grnId,
          state,
        ]);
        const evidence = await tx.query(
          "SELECT product_id,approved_quantity::text,received_quantity::text,(approved_quantity-received_quantity)::text AS shortage FROM inventory.grn_lines WHERE grn_id=$1",
          [input.grnId],
        );
        await this.b.event(
          tx,
          p,
          current,
          "delivery.reconciled",
          input.reason,
          request,
          { grnId: input.grnId, state, lines: evidence },
        );
        return { id: input.grnId, state };
      },
    );
  }
  async delivery(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof schemas.delivery>,
    request: string,
  ) {
    const doc = await this.b.doc(p, id);
    return this.b.access.command(
      p,
      input.sourceEvent,
      "procurement.delivery",
      [doc.branch_id],
      "warehouse.transfers.create",
      { id, ...input },
      async (tx) => {
        const current = await this.b.doc(p, id, tx, true);
        if (
          input.branchId !== current.branch_id ||
          current.kind !== "order" ||
          current.state !== "approved"
        )
          throw new ConflictException("Approved PO required");
        const [approver] = await tx.query<{ actor_id: string }>(
          "SELECT actor_id FROM procurement.decisions WHERE document_id=$1 AND approved=true ORDER BY step DESC LIMIT 1",
          [id],
        );
        if (!approver || approver.actor_id === current.created_by)
          throw new ForbiddenException();
        const lines = await this.b.lines(tx, id);
        if (
          new Set(input.lines.map((l) => l.orderLineId)).size !==
          input.lines.length
        )
          throw new BadRequestException();
        const grn = this.b.uuid(),
          delivery = this.b.uuid();
        await this.b.ledger.ensureBranch(
          tx,
          p.organizationId,
          current.branch_id,
        );
        await tx.query(
          "INSERT INTO inventory.grns(id,organization_id,branch_id,supplier_reference,created_by) VALUES($1,$2,$3,$4,$5)",
          [
            grn,
            p.organizationId,
            current.branch_id,
            "PO-" + id.slice(0, 8) + "-" + delivery,
            current.created_by,
          ],
        );
        await tx.query(
          "INSERT INTO procurement.deliveries(id,organization_id,order_id,grn_id,delivery_reference,expected_on) VALUES($1,$2,$3,$4,$5,$6)",
          [
            delivery,
            p.organizationId,
            id,
            grn,
            input.deliveryReference,
            input.expectedOn,
          ],
        );
        for (const item of input.lines) {
          const line = lines.find((l) => l.id === item.orderLineId);
          if (!line) throw new BadRequestException();
          const product = await this.b.receiving.product(
            tx,
            p,
            line.product_id,
          );
          await this.b.receiving.quantity(
            tx,
            p,
            line.product_id,
            item.quantity,
            product.unit,
          );
          const [allocated] = await tx.query<{ q: string }>(
            "SELECT COALESCE(sum(CASE WHEN h.state='received' THEN g.received_quantity ELSE g.approved_quantity END),0)::text AS q FROM procurement.delivery_lines dl JOIN inventory.grn_lines g ON g.id=dl.grn_line_id JOIN inventory.grns h ON h.id=g.grn_id WHERE dl.order_line_id=$1 AND h.state<>'canceled'",
            [line.id],
          );
          if (
            !withinTolerance(
              decimal(
                fixed(allocated?.q ?? "0", 3) + fixed(item.quantity, 3),
                3,
              ),
              line.quantity,
              current.tolerance_bps,
            )
          )
            throw new ConflictException(
              "Delivery exceeds approved PO tolerance; approve a supplemental PO",
            );
          const gid = this.b.uuid();
          await tx.query(
            "INSERT INTO inventory.grn_lines(id,organization_id,grn_id,product_id,entered_quantity,unit_code,factor,approved_quantity,unit_cost) VALUES($1,$2,$3,$4,$5,$6,1,$5,$7)",
            [
              gid,
              p.organizationId,
              grn,
              line.product_id,
              item.quantity,
              product.unit,
              line.unit_cost,
            ],
          );
          await tx.query(
            "INSERT INTO procurement.delivery_lines(organization_id,delivery_id,order_line_id,grn_line_id) VALUES($1,$2,$3,$4)",
            [p.organizationId, delivery, line.id, gid],
          );
        }
        await tx.query(
          "UPDATE inventory.grns SET state='approved',approved_by=$2,approved_at=now() WHERE id=$1",
          [grn, approver.actor_id],
        );
        await this.b.event(
          tx,
          p,
          current,
          "delivery.grn.created",
          input.deliveryReference,
          request,
          { grnId: grn },
        );
        return { id: delivery, grnId: grn, state: "approved" };
      },
    );
  }
}
