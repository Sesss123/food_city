import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { procurementCommands as schemas, type z } from "@retail/validation";
import type { IdentityContext } from "../identity/types.js";
import type { Sql } from "../identity/store.js";
import { ProcurementBase, type PurchaseDoc } from "./base.js";
import { fixed } from "./math.js";
import { PostgresDocuments, purchaseOrderPdf } from "./storage.js";
@Injectable()
export class PurchasingAccounting {
  constructor(
    @Inject(ProcurementBase) readonly b: ProcurementBase,
    @Inject(PostgresDocuments) readonly files: PostgresDocuments,
  ) {}
  async evaluate(tx: Sql, p: IdentityContext, doc: PurchaseDoc) {
    if (doc.kind !== "invoice" || !doc.parent_id)
      throw new BadRequestException();
    const order = await this.b.doc(p, doc.parent_id, tx, true);
    if (order.kind !== "order" || order.state !== "approved")
      throw new ConflictException();
    const orderLines = await this.b.lines(tx, order.id),
      lines = await this.b.lines(tx, doc.id),
      evidence: Record<string, unknown>[] = [];
    let matched = true;
    for (const line of lines) {
      const original = orderLines.find(
        (l) => l.id === line.order_line_id && l.product_id === line.product_id,
      );
      if (!original) throw new BadRequestException();
      const [received] = await tx.query<{ q: string }>(
        "SELECT COALESCE(sum(g.received_quantity),0)::text AS q FROM procurement.delivery_lines dl JOIN inventory.grn_lines g ON g.id=dl.grn_line_id WHERE dl.order_line_id=$1",
        [original.id],
      );
      const [returned] = await tx.query<{ q: string }>(
        "SELECT COALESCE(sum(l.quantity),0)::text AS q FROM procurement.lines l JOIN procurement.documents d ON d.id=l.document_id WHERE l.order_line_id=$1 AND d.kind='return' AND d.state='posted'",
        [original.id],
      );
      const [invoiced] = await tx.query<{ q: string }>(
        "SELECT COALESCE(sum(l.quantity),0)::text AS q FROM procurement.lines l JOIN procurement.documents d ON d.id=l.document_id WHERE l.order_line_id=$1 AND d.kind='invoice' AND d.state IN ('matched','posted') AND d.id<>$2",
        [original.id, doc.id],
      );
      const available =
        fixed(received?.q ?? "0", 3) -
        fixed(returned?.q ?? "0", 3) -
        fixed(invoiced?.q ?? "0", 3);
      const quantityOk = fixed(line.quantity, 3) <= available,
        priceOk =
          fixed(line.unit_cost) === fixed(original.unit_cost) &&
          line.tax_bps === original.tax_bps;
      matched &&= quantityOk && priceOk;
      evidence.push({
        invoiceLineId: line.id,
        orderLineId: original.id,
        received: received?.q,
        returned: returned?.q,
        alreadyInvoiced: invoiced?.q,
        invoiceQuantity: line.quantity,
        invoiceCost: line.unit_cost,
        orderCost: original.unit_cost,
        quantityOk,
        priceOk,
      });
    }
    return { matched, evidence };
  }
  async match(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof schemas.match>,
    request: string,
  ) {
    const doc = await this.b.doc(p, id);
    return this.b.access.command(
      p,
      input.sourceEvent,
      "invoice.match",
      [doc.branch_id],
      "finance.post",
      { id, ...input },
      async (tx) => {
        const current = await this.b.doc(p, id, tx, true);
        if (
          input.branchId !== current.branch_id ||
          !["draft", "disputed", "matched"].includes(current.state)
        )
          throw new ConflictException();
        const result = await this.evaluate(tx, p, current);
        await tx.query(
          "INSERT INTO procurement.matches(organization_id,invoice_id,evidence,matched) VALUES($1,$2,$3,$4)",
          [
            p.organizationId,
            id,
            JSON.stringify(result.evidence),
            result.matched,
          ],
        );
        const state = result.matched ? "matched" : "disputed";
        await this.b.state(tx, id, state);
        await this.b.event(
          tx,
          p,
          current,
          "invoice.matched",
          state,
          request,
          result,
        );
        return { id, state, ...result };
      },
    );
  }
  async post(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof schemas.post>,
    request: string,
  ) {
    const doc = await this.b.doc(p, id),
      permission =
        doc.kind === "return" ? "warehouse.transfers.create" : "finance.post";
    return this.b.access.command(
      p,
      input.sourceEvent,
      "procurement.post",
      [doc.branch_id],
      permission,
      { id, ...input },
      async (tx) => {
        const current = await this.b.doc(p, id, tx, true);
        if (current.branch_id !== input.branchId)
          throw new ForbiddenException();
        const lines = await this.b.lines(tx, id);
        if (current.kind === "invoice") {
          if (
            current.state !== "matched" ||
            current.created_by === p.userId ||
            !current.due_on
          )
            throw new ForbiddenException(
              "Different finance poster and explicit due date required",
            );
          const result = await this.evaluate(tx, p, current);
          if (!result.matched)
            throw new ConflictException("Three-way match is stale or disputed");
          const payable = this.b.uuid();
          await tx.query(
            "INSERT INTO procurement.payables(id,organization_id,branch_id,supplier_id,invoice_id,amount,due_on,authorized_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
            [
              payable,
              p.organizationId,
              current.branch_id,
              current.supplier_id,
              id,
              current.total,
              current.due_on,
              p.userId,
            ],
          );
          await tx.query(
            "INSERT INTO procurement.ap_entries(organization_id,payable_id,document_id,kind,amount,actor_id) VALUES($1,$2,$3,'invoice',$4,$5)",
            [p.organizationId, payable, id, current.total, p.userId],
          );
        } else if (current.kind === "credit") {
          if (current.state !== "approved" || !current.parent_id)
            throw new ConflictException();
          const payable = await this.b.payable(tx, p, current.parent_id);
          if (
            fixed(current.total) >
            fixed(await this.b.outstanding(tx, payable.id))
          )
            throw new ConflictException(
              "Credit exceeds remaining payable; debit balance needs separate finance workflow",
            );
          await tx.query(
            "INSERT INTO procurement.ap_entries(organization_id,payable_id,document_id,kind,amount,actor_id) VALUES($1,$2,$3,'credit',$4,$5)",
            [p.organizationId, payable.id, id, "-" + current.total, p.userId],
          );
        } else if (current.kind === "return") {
          if (current.state !== "approved" || !current.parent_id)
            throw new ConflictException();
          await this.b.doc(p, current.parent_id, tx, true);
          await this.b.ledger.lock(
            tx,
            p.organizationId,
            lines.map((l) => ({
              branchId: current.branch_id,
              productId: l.product_id,
            })),
          );
          const legs = [];
          for (const line of lines) {
            const [position] = await tx.query<{
              bin_id: string;
              lot_id: string;
              quantity: string;
            }>(
              "SELECT bin_id,lot_id,quantity::text FROM inventory.positions WHERE id=$1 AND organization_id=$2 AND branch_id=$3 AND product_id=$4",
              [
                line.position_id,
                p.organizationId,
                current.branch_id,
                line.product_id,
              ],
            );
            if (
              !position ||
              fixed(position.quantity, 3) < fixed(line.quantity, 3)
            )
              throw new ConflictException("Return exceeds actual stock");
            const [remaining] = await tx.query<{ q: string }>(
              "SELECT (COALESCE((SELECT sum(g.received_quantity) FROM procurement.delivery_lines dl JOIN inventory.grn_lines g ON g.id=dl.grn_line_id WHERE dl.order_line_id=$1),0)-COALESCE((SELECT sum(l.quantity) FROM procurement.lines l JOIN procurement.documents d ON d.id=l.document_id WHERE l.order_line_id=$1 AND d.kind='return' AND d.state='posted'),0))::text AS q",
              [line.order_line_id],
            );
            if (fixed(line.quantity, 3) > fixed(remaining?.q ?? "0", 3))
              throw new ConflictException(
                "Return exceeds net received quantity",
              );
            const [bin] = await tx.query<{ kind: string }>(
              "SELECT kind FROM inventory.bins WHERE id=$1",
              [position.bin_id],
            );
            if (!bin || ["reserved", "transit"].includes(bin.kind))
              throw new ConflictException("Committed stock cannot be returned");
            legs.push({
              branchId: current.branch_id,
              productId: line.product_id,
              binId: position.bin_id,
              lotId: position.lot_id,
              quantity: "-" + line.quantity,
              key: line.id,
            });
          }
          await this.b.ledger.post(
            tx,
            p,
            {
              kind: "purchase_return",
              event: input.sourceEvent,
              reference: id,
              reason: current.reason.slice(0, 300),
              requestId: request,
            },
            legs,
          );
        } else
          throw new BadRequestException("Document has no posting operation");
        await this.b.state(tx, id, "posted");
        await this.b.event(
          tx,
          p,
          current,
          "document.posted",
          current.reason,
          request,
        );
        return { id, state: "posted" };
      },
    );
  }
  async settle(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof schemas.settle>,
    request: string,
  ) {
    const doc = await this.b.doc(p, id);
    return this.b.access.command(
      p,
      input.sourceEvent,
      "payment.settlement",
      [doc.branch_id],
      "finance.payments.record",
      { id, ...input },
      async (tx) => {
        const current = await this.b.doc(p, id, tx, true);
        if (
          current.branch_id !== input.branchId ||
          current.kind !== "payment" ||
          current.state !== "approved" ||
          !current.parent_id ||
          input.settledOn > new Date().toISOString().slice(0, 10)
        )
          throw new ConflictException(
            "Approved payment and actual settlement date required",
          );
        const [decision] = await tx.query(
          "SELECT id FROM procurement.decisions WHERE document_id=$1 AND actor_id=$2",
          [id, p.userId],
        );
        if (decision)
          throw new ForbiddenException(
            "Payment authorizer cannot record settlement",
          );
        const payable = await this.b.payable(tx, p, current.parent_id),
          file = await this.files.get(
            tx,
            p.organizationId,
            input.evidenceDocument,
          );
        if (!file || ![id, current.parent_id].includes(file.document_id))
          throw new BadRequestException(
            "Evidence must belong to payment or invoice",
          );
        if (
          fixed(current.total) > fixed(await this.b.outstanding(tx, payable.id))
        )
          throw new ConflictException("Payment exceeds outstanding liability");
        await tx.query(
          "INSERT INTO procurement.settlements(organization_id,payment_id,payable_id,external_reference,evidence_document,recorded_by,settled_on) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            p.organizationId,
            id,
            payable.id,
            input.externalReference,
            input.evidenceDocument,
            p.userId,
            input.settledOn,
          ],
        );
        await tx.query(
          "INSERT INTO procurement.ap_entries(organization_id,payable_id,document_id,kind,amount,actor_id) VALUES($1,$2,$3,'payment',$4,$5)",
          [p.organizationId, payable.id, id, "-" + current.total, p.userId],
        );
        await this.b.state(tx, id, "settled");
        await this.b.event(
          tx,
          p,
          current,
          "payment.evidenced",
          input.externalReference,
          request,
        );
        return {
          id,
          state: "settled",
          outstanding: await this.b.outstanding(tx, payable.id),
        };
      },
    );
  }
  async upload(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof schemas.upload>,
    request: string,
  ) {
    const doc = await this.b.doc(p, id);
    return this.b.access.command(
      p,
      input.sourceEvent,
      "document.upload",
      [doc.branch_id],
      ["invoice", "credit", "payment"].includes(doc.kind)
        ? "finance.post"
        : "purchases.manage",
      { id, ...input },
      async (tx) => {
        if (doc.branch_id !== input.branchId) throw new ForbiddenException();
        const content = Buffer.from(input.base64, "base64");
        if (
          content.toString("base64") !== input.base64 ||
          content.length > 2097152 ||
          (input.mime === "application/pdf" &&
            !content.subarray(0, 5).equals(Buffer.from("%PDF-")))
        )
          throw new BadRequestException("Invalid bounded document content");
        const file = await this.files.put(
          tx,
          {
            organizationId: p.organizationId,
            branchId: doc.branch_id,
            documentId: id,
          },
          input.name,
          input.mime,
          content,
        );
        await this.b.event(
          tx,
          p,
          doc,
          "document.attached",
          input.name,
          request,
          { fileId: file },
        );
        return { id: file };
      },
    );
  }
  async pdf(
    p: IdentityContext,
    id: string,
    input: z.infer<typeof schemas.pdf>,
    request: string,
  ) {
    const doc = await this.b.doc(p, id);
    return this.b.access.command(
      p,
      input.sourceEvent,
      "order.pdf",
      [doc.branch_id],
      "purchases.read",
      { id, ...input },
      async (tx) => {
        const current = await this.b.doc(p, id, tx, true);
        if (
          input.branchId !== current.branch_id ||
          current.kind !== "order" ||
          current.state !== "approved"
        )
          throw new ConflictException(
            "Only approved PO may generate supplier PDF",
          );
        const supplier = current.supplier_snapshot as {
          name: string;
          address: string;
        };
        const rows = await tx.query<{
          sku: string;
          name: string;
          quantity: string;
          unit_cost: string;
          tax_bps: number;
          total: string;
        }>(
          "SELECT l.sku,l.name,l.quantity::text,l.unit_cost::text,l.tax_bps,l.total::text FROM procurement.lines l WHERE l.document_id=$1 ORDER BY l.id",
          [id],
        );
        const content = purchaseOrderPdf([
          "RETAILCORE PURCHASE ORDER",
          current.reference,
          "Document " + id,
          "Supplier: " + supplier?.name,
          "Address: " + supplier?.address,
          "Currency LKR | payment terms " + current.terms_days + " days",
          "Expected: " + (current.expected_on ?? "Not specified"),
          "Approved immutable purchase order",
          ...rows.flatMap((l) => [
            l.sku + " " + l.name,
            "Qty " +
              l.quantity +
              " | Unit cost " +
              l.unit_cost +
              " | Tax bps " +
              l.tax_bps +
              " | Total " +
              l.total,
          ]),
          "TOTAL LKR " + current.total,
          "Reason: " + current.reason,
          "Unicode names are retained in the authenticated source document.",
        ]);
        const fileId = await this.files.put(
          tx,
          {
            organizationId: p.organizationId,
            branchId: current.branch_id,
            documentId: id,
          },
          "PO-" + id + ".pdf",
          "application/pdf",
          content,
        );
        await this.b.event(
          tx,
          p,
          current,
          "order.pdf.generated",
          "Approved PO PDF",
          request,
          { fileId },
        );
        return { id: fileId };
      },
    );
  }
  async file(p: IdentityContext, id: string) {
    const file = await this.files.get(
      this.b.access.auth.store,
      p.organizationId,
      id,
    );
    if (!file) throw new NotFoundException();
    await this.b.doc(p, file.document_id);
    return {
      id: file.id,
      name: file.name,
      mime: file.mime,
      sha256: file.sha256,
      base64: Buffer.from(file.content).toString("base64"),
    };
  }
}
