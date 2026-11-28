import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { inventoryRuntime } from "./inventory-runtime.mjs";
const native = process.argv.includes("--native");
if (native) {
  const url = process.env.PROCUREMENT_TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.includes("procurement_test")) {
    console.error(
      "BLOCKED: explicit disposable PROCUREMENT_TEST_DATABASE_URL with procurement_test and inventory_test in name required",
    );
    process.exit(2);
  }
  process.env.INVENTORY_TEST_DATABASE_URL = url;
}
const r = await inventoryRuntime(native);
await (await import("./finance-fixture.mjs")).enableAccounting(r);
const { ProcurementBase } =
    await import("../../apps/api/dist/procurement/base.js"),
  { Suppliers } = await import("../../apps/api/dist/procurement/suppliers.js"),
  { PurchasingDocuments } =
    await import("../../apps/api/dist/procurement/documents.js"),
  { PurchasingAccounting } =
    await import("../../apps/api/dist/procurement/accounting.js"),
  { PurchasingQueries } =
    await import("../../apps/api/dist/procurement/queries.js"),
  { PostgresDocuments } =
    await import("../../apps/api/dist/procurement/storage.js");
const b = new ProcurementBase(r.access, r.ledger, r.receiving),
  suppliers = new Suppliers(b),
  docs = new PurchasingDocuments(b),
  accounting = new PurchasingAccounting(b, new PostgresDocuments()),
  queries = new PurchasingQueries(b),
  event = () => randomUUID(),
  request = () => randomUUID(),
  base = () => ({ branchId: r.branch, sourceEvent: event() }),
  date = new Date().toISOString().slice(0, 10);
try {
  const third = await r.user("system-owner"),
    fourth = await r.user("system-owner"),
    fifth = await r.user("system-owner");
  const supplier = await suppliers.supplier(
    r.owner,
    {
      ...base(),
      code: "SQL-" + event().slice(0, 8),
      name: "Procurement SQL fixture",
      address: "Integration only",
      taxReference: "",
      paymentDays: 30,
      active: true,
    },
    request(),
  );
  const product = await r.product();
  await suppliers.policy(
    r.owner,
    {
      ...base(),
      quantityToleranceBps: 0,
      steps: [
        { minimum: "0", permission: "purchases.approve" },
        { minimum: "500", permission: "purchases.approve.high" },
      ],
    },
    request(),
  );
  const agreement = await suppliers.agreement(
    r.owner,
    {
      ...base(),
      supplierId: supplier.id,
      productId: product,
      supplierSku: "SUP-TEST",
      unitCost: "100",
      minimumQuantity: "1",
      startsOn: date,
      endsOn: "2099-12-31",
      leadDays: 2,
    },
    request(),
  );
  const create = async (
    actor,
    kind,
    parent,
    quantity = "10",
    cost = "100",
    extra = {},
  ) =>
    docs.create(
      actor,
      {
        ...base(),
        kind,
        supplierId: supplier.id,
        reference: kind + "-" + event(),
        reason: "SQL purchasing fixture",
        ...(parent ? { parentId: parent.id } : {}),
        expectedOn: date,
        dueOn: date,
        lines:
          kind === "payment"
            ? []
            : [
                {
                  productId: product,
                  quantity,
                  unitCost: cost,
                  taxBps: 0,
                  ...(parent?.line ? { orderLineId: parent.line } : {}),
                  ...extra,
                },
              ],
        ...(kind === "payment" ? { amount: cost } : {}),
      },
      request(),
    );
  const approve = async (doc, creator, actors) => {
    await docs.submit(creator, doc.id, base(), request());
    for (const actor of actors)
      await docs.decide(
        actor,
        doc.id,
        { ...base(), approved: true, note: "Verified test evidence" },
        request(),
      );
  };
  const req = await create(r.owner, "requisition", null);
  await docs.submit(r.owner, req.id, base(), request());
  await assert.rejects(
    docs.decide(
      r.owner,
      req.id,
      { ...base(), approved: true, note: "Self approval" },
      request(),
    ),
  );
  await docs.decide(
    r.other,
    req.id,
    { ...base(), approved: true, note: "First level" },
    request(),
  );
  assert.equal((await b.doc(r.owner, req.id)).state, "pending");
  await assert.rejects(
    docs.decide(
      r.other,
      req.id,
      { ...base(), approved: true, note: "Cannot approve twice" },
      request(),
    ),
  );
  await docs.decide(
    third,
    req.id,
    { ...base(), approved: true, note: "Second level" },
    request(),
  );
  const reqLine = (await b.lines(r.store, req.id))[0],
    order = await create(
      r.owner,
      "order",
      { id: req.id, line: reqLine.id },
      "10",
      "100",
      { agreementId: agreement.id },
    );
  await approve(order, r.owner, [r.other, third]);
  const ol = (await b.lines(r.store, order.id))[0];
  await assert.rejects(
    r.store.query(
      "UPDATE procurement.lines SET unit_cost=1 WHERE document_id=$1",
      [order.id],
    ),
  );
  await assert.rejects(
    docs.cancel(
      r.owner,
      order.id,
      { ...base(), reason: "Unauthorized approved cancellation" },
      request(),
    ),
  );
  const deliveryBody = {
    ...base(),
    deliveryReference: "DEL-" + event(),
    expectedOn: date,
    lines: [{ orderLineId: ol.id, quantity: "6" }],
  };
  const delivery = await docs.delivery(
    r.sourceStaff,
    order.id,
    deliveryBody,
    request(),
  );
  assert.deepEqual(
    await docs.delivery(r.sourceStaff, order.id, deliveryBody, request()),
    delivery,
  );
  await assert.rejects(
    docs.delivery(
      r.sourceStaff,
      order.id,
      {
        ...base(),
        deliveryReference: "OVER",
        expectedOn: date,
        lines: [{ orderLineId: ol.id, quantity: "5" }],
      },
      request(),
    ),
  );
  const grn = await r.receiving.get(r.owner, delivery.grnId),
    salesBin = await r.ledger.bin(r.store, r.org, r.branch, "SALES");
  const receiptBody = {
    sourceEvent: event(),
    items: [
      {
        lineId: grn.lines[0].id,
        quantity: "6",
        lotCode: "PROC-LOT",
        expiresOn: null,
        binId: salesBin,
      },
    ],
  };
  await r.receiving.receive(r.sourceStaff, grn.id, receiptBody, request());
  await r.receiving.receive(r.sourceStaff, grn.id, receiptBody, request());
  await assert.rejects(
    r.receiving.receive(r.sourceStaff, grn.id, {
      ...receiptBody,
      sourceEvent: event(),
      items: [{ ...receiptBody.items[0], quantity: "1", lotCode: "PROC-OVER" }],
    }, request()),
    "new event cannot over-receive a fully posted GRN",
  );
  assert.equal(
    (await r.queries.dashboard(r.owner, r.branch)).available,
    "6.000",
  );
  const invoice = await create(
    r.owner,
    "invoice",
    { id: order.id, line: ol.id },
    "6",
  );
  assert.equal(
    (await accounting.match(r.owner, invoice.id, base(), request())).matched,
    true,
  );
  await assert.rejects(accounting.post(r.owner, invoice.id, base(), request()));
  await accounting.post(r.other, invoice.id, base(), request());
  const overInvoice = await create(
    r.owner,
    "invoice",
    { id: order.id, line: ol.id },
    "1",
    "101",
  );
  assert.equal(
    (await accounting.match(r.owner, overInvoice.id, base(), request())).state,
    "disputed",
  );
  await assert.rejects(
    accounting.post(r.other, overInvoice.id, base(), request()),
  );
  const stock = (
    await r.queries.stock(r.owner, {
      branchId: r.branch,
      q: "",
      limit: 50,
      days: 30,
    })
  ).items[0];
  const ret = await create(
    r.owner,
    "return",
    { id: order.id, line: ol.id },
    "1",
    "100",
    { positionId: stock.id },
  );
  await approve(ret, r.owner, [r.other]);
  await accounting.post(r.sourceStaff, ret.id, base(), request());
  await assert.rejects(
    accounting.post(r.sourceStaff, ret.id, base(), request()),
    "a posted supplier return cannot be posted again under a new event",
  );
  assert.equal(
    (await r.queries.dashboard(r.owner, r.branch)).available,
    "5.000",
  );
  const il = (await b.lines(r.store, invoice.id))[0],
    credit = await create(
      r.owner,
      "credit",
      { id: invoice.id, line: il.id },
      "1",
    );
  await approve(credit, r.owner, [r.other]);
  await accounting.post(r.other, credit.id, base(), request());
  const payable = await b.payable(r.store, r.owner, invoice.id, false);
  assert.equal(await b.outstanding(r.store, payable.id), "500.0000");
  const payment = await create(
    r.owner,
    "payment",
    { id: invoice.id },
    "0",
    "500",
  );
  await docs.submit(r.owner, payment.id, base(), request());
  await assert.rejects(
    docs.decide(
      third,
      payment.id,
      {
        ...base(),
        approved: true,
        note: "PO approver is segregated from payment approval",
      },
      request(),
    ),
  );
  await assert.rejects(
    docs.decide(
      r.other,
      payment.id,
      {
        ...base(),
        approved: true,
        note: "Invoice poster cannot authorize payment",
      },
      request(),
    ),
  );
  await docs.decide(
    fourth,
    payment.id,
    { ...base(), approved: true, note: "Separate payment authorization" },
    request(),
  );
  const file = await accounting.upload(
    r.owner,
    payment.id,
    {
      ...base(),
      name: "bank-evidence.txt",
      mime: "text/plain",
      base64: Buffer.from(
        "Recorded external settlement test evidence",
      ).toString("base64"),
    },
    request(),
  );
  const settled = {
    ...base(),
    externalReference: "BANK-" + event(),
    evidenceDocument: file.id,
    settledOn: date,
  };
  await assert.rejects(
    accounting.settle(fourth, payment.id, settled, request()),
  );
  assert.equal(
    (await accounting.settle(fifth, payment.id, settled, request()))
      .outstanding,
    "0.0000",
  );
  await accounting.settle(fifth, payment.id, settled, request());
  await assert.rejects(
    accounting.settle(fifth, payment.id, { ...settled, sourceEvent: event() }, request()),
    "a settled payment cannot create a second settlement under a new event",
  );
  const excessCredit = await create(r.owner, "credit", { id: invoice.id, line: il.id }, "5");
  await approve(excessCredit, r.owner, [r.other]);
  await assert.rejects(
    accounting.post(r.other, excessCredit.id, base(), request()),
    "credit note cannot exceed the remaining payable after settlement",
  );
  assert.equal((await b.outstanding(r.store, payable.id)), "0.0000");
  const pdf = await accounting.pdf(r.owner, order.id, base(), request());
  mkdirSync("tmp/pdfs", { recursive: true });
  writeFileSync(
    "tmp/pdfs/procurement-order.pdf",
    Buffer.from((await accounting.file(r.owner, pdf.id)).base64, "base64"),
  );
  assert.ok(
    Buffer.from((await accounting.file(r.owner, pdf.id)).base64, "base64")
      .toString()
      .startsWith("%PDF-"),
  );
  await assert.rejects(queries.document(r.destinationStaff, order.id));
  await queries.list(r.owner, "documents", {
    branchId: r.branch,
    q: "",
    page: 1,
    limit: 25,
    sort: "created",
    direction: "desc",
  });
  await queries.list(r.owner, "payables", {
    branchId: r.branch,
    q: "",
    page: 1,
    limit: 25,
    sort: "created",
    direction: "desc",
  });

  const shortDelivery = await docs.delivery(
    r.sourceStaff,
    order.id,
    {
      ...base(),
      deliveryReference: "SHORT-" + event(),
      expectedOn: date,
      lines: [{ orderLineId: ol.id, quantity: "4" }],
    },
    request(),
  );
  const shortGrn = await r.receiving.get(r.owner, shortDelivery.grnId);
  await r.receiving.receive(
    r.sourceStaff,
    shortGrn.id,
    {
      sourceEvent: event(),
      items: [
        {
          lineId: shortGrn.lines[0].id,
          quantity: "2",
          lotCode: "SHORT-LOT",
          expiresOn: null,
          binId: salesBin,
        },
      ],
    },
    request(),
  );
  await docs.closeDelivery(
    r.other,
    order.id,
    {
      ...base(),
      grnId: shortGrn.id,
      reason: "Supplier confirmed two units undelivered",
    },
    request(),
  );
  const replacement = await docs.delivery(
    r.sourceStaff,
    order.id,
    {
      ...base(),
      deliveryReference: "REPLACE-" + event(),
      expectedOn: date,
      lines: [{ orderLineId: ol.id, quantity: "2" }],
    },
    request(),
  );
  await docs.closeDelivery(
    r.other,
    order.id,
    {
      ...base(),
      grnId: replacement.grnId,
      reason: "Supplier canceled unreceived replacement",
    },
    request(),
  );
  assert.equal(
    (await r.receiving.get(r.owner, replacement.grnId)).state,
    "canceled",
  );
  const revisionReq = await create(r.owner, "requisition", null, "1");
  await approve(revisionReq, r.owner, [r.other]);
  const revisionReqLine = (await b.lines(r.store, revisionReq.id))[0];
  const originalOrder = await create(
    r.owner,
    "order",
    { id: revisionReq.id, line: revisionReqLine.id },
    "1",
  );
  await approve(originalOrder, r.owner, [r.other]);
  const revised = await docs.create(
    r.owner,
    {
      ...base(),
      kind: "order",
      supplierId: supplier.id,
      reference: "REV-" + event(),
      reason: "Documented revised delivery date",
      parentId: revisionReq.id,
      revisionOf: originalOrder.id,
      expectedOn: date,
      dueOn: null,
      lines: [
        {
          productId: product,
          quantity: "1",
          unitCost: "100",
          taxBps: 0,
          orderLineId: revisionReqLine.id,
        },
      ],
    },
    request(),
  );
  assert.equal((await b.doc(r.owner, originalOrder.id)).state, "superseded");
  assert.equal(revised.state, "draft");
  await assert.rejects(
    r.store.query(
      "INSERT INTO procurement.lines SELECT gen_random_uuid(),organization_id,document_id,product_id,sku,name,unit,quantity,unit_cost,tax_bps,total,order_line_id,position_id,agreement_id FROM procurement.lines WHERE document_id=$1",
      [order.id],
    ),
  );
  await queries.report(r.owner, r.branch, "performance");
  await queries.report(r.owner, r.branch, "suggestions");
  await queries.notifications(r.other, r.branch);
  const supplierBefore = await queries.supplier(r.owner, supplier.id, r.branch);
  await suppliers.supplier(
    r.owner,
    {
      ...base(),
      code: supplierBefore.code,
      name: "Revised supplier profile",
      address: "Revised address",
      taxReference: "",
      paymentDays: 45,
      active: true,
      version: 1,
    },
    request(),
    supplier.id,
  );
  assert.equal(
    (await queries.supplier(r.owner, supplier.id, r.branch)).history.length,
    1,
  );
  await suppliers.agreement(
    r.owner,
    {
      ...base(),
      supplierId: supplier.id,
      productId: product,
      supplierSku: "SUP-TEST",
      unitCost: "101",
      minimumQuantity: "1",
      startsOn: date,
      endsOn: "2099-12-31",
      leadDays: 3,
    },
    request(),
  );
  assert.equal(
    (
      await r.store.query(
        "SELECT unit_cost::text FROM procurement.agreements WHERE id=$1",
        [agreement.id],
      )
    )[0].unit_cost,
    "100.0000",
  );
  await assert.rejects(
    r.store.query("UPDATE procurement.agreements SET unit_cost=1 WHERE id=$1", [
      agreement.id,
    ]),
  );
  const reprinted = await accounting.pdf(r.owner, order.id, base(), request());
  assert.ok(
    Buffer.from((await accounting.file(r.owner, reprinted.id)).base64, "base64")
      .toString()
      .includes("Procurement SQL fixture"),
    "PO PDF retains approved supplier profile after master revision",
  );
  if (!native) {
    await r.database.exec("CREATE ROLE procurement_runtime_check NOLOGIN");
    for (const area of ["identity", "retail", "inventory", "procurement"])
      await r.database.exec(
        readFileSync("infrastructure/" + area + "-runtime-grants.sql", "utf8")
          .split("\n")
          .filter((line) => !line.trim().startsWith("\\"))
          .join("\n")
          .replaceAll(':"runtime_role"', "procurement_runtime_check"),
      );
    await r.database.exec("SET ROLE procurement_runtime_check");
    await create(r.owner, "requisition", null, "1");
    await assert.rejects(
      r.store.query(
        "UPDATE procurement.lines SET unit_cost=0 WHERE document_id=$1",
        [order.id],
      ),
    );
    await assert.rejects(
      r.store.query("UPDATE retail.stock SET quantity=0 WHERE branch_id=$1", [
        r.branch,
      ]),
    );
    await r.database.exec("RESET ROLE");
  }
  assert.equal((await r.audit.verify(r.org)).valid, true);
  console.log(
    "PASS (" +
      r.mode +
      "): migration 005, suppliers/price history, tier approvals, PO freeze, partial/tolerance GRNs, stock retry, three-way disputes, dual AP posting, lot return, credit, segregated evidence settlement, PO PDF, scoped reports and audit",
  );
} finally {
  await r.close();
}
