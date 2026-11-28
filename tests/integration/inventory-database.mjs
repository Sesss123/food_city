import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { inventoryRuntime } from "./inventory-runtime.mjs";
const r = await inventoryRuntime(process.argv.includes("--native"));
const event = () => randomUUID(),
  request = () => randomUUID(),
  future = (days) =>
    new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
try {
  const product = await r.product();
  await r.receiving.configureUnit(
    r.owner,
    {
      branchId: r.branch,
      productId: product,
      code: "case",
      factor: "12",
      expiryRequired: true,
      sourceEvent: event(),
    },
    request(),
  );
  const first = await r.receive(product, "1", {
      unit: "case",
      expiresOn: future(20),
      lotCode: "LATER",
      unitCost: "2.5",
    }),
    second = await r.receive(product, "1", {
      unit: "case",
      expiresOn: future(5),
      lotCode: "EARLY",
      unitCost: "3",
    });
  assert.equal(
    (await r.queries.dashboard(r.owner, r.branch)).available,
    "24.000",
    "approved case receipts project base quantities",
  );
  assert.deepEqual(
    await r.receiving.receive(r.owner, first.created.id, first.body, request()),
    first.receipt,
    "source-event replay returns original receipt",
  );
  await assert.rejects(
    r.receiving.receive(
      r.owner,
      first.created.id,
      { ...first.body, sourceEvent: event() },
      request(),
    ),
    "closed approved GRN cannot receive twice",
  );
  await assert.rejects(
    r.store.query("UPDATE retail.stock SET quantity=999 WHERE branch_id=$1", [
      r.branch,
    ]),
    "direct compatibility balance mutation denied",
  );
  await assert.rejects(
    r.store.query(
      "UPDATE inventory.positions SET quantity=999 WHERE branch_id=$1",
      [r.branch],
    ),
    "direct lot balance mutation denied",
  );
  await assert.rejects(
    r.store.query(
      "UPDATE inventory.movements SET reason=$1 WHERE organization_id=$2",
      ["changed", r.org],
    ),
    "ledger immutable",
  );
  await assert.rejects(
    r.queries.stock(r.destinationStaff, {
      branchId: r.branch,
      q: "",
      limit: 50,
      days: 30,
    }),
    "cross-branch stock access denied",
  );
  const sale = event();
  await r.store.transaction("sale-test", (tx) =>
    r.ledger.issue(
      tx,
      r.owner,
      r.branch,
      [{ productId: product, quantity: "3" }],
      sale,
      request(),
    ),
  );
  const issued = await r.store.query(
    "SELECT l.code,m.quantity::text FROM inventory.movements m JOIN inventory.lots l ON l.id=m.lot_id WHERE m.reference_id=$1 AND m.kind='sale'",
    [sale],
  );
  assert.equal(issued[0].code, "EARLY", "FEFO takes earliest eligible expiry");
  await r.store.transaction("return-test", (tx) =>
    r.ledger.returns(
      tx,
      r.owner,
      r.branch,
      [{ productId: product, quantity: "1" }],
      sale,
      event(),
      true,
      request(),
    ),
  );
  assert.equal(
    (await r.queries.dashboard(r.owner, r.branch)).available,
    "22.000",
    "partial return restores original eligible lot",
  );
  const transfer = await r.transfers.create(
    r.destinationStaff,
    {
      sourceBranch: r.branch,
      destinationBranch: r.destination,
      reason: "SQL distribution fixture",
      lines: [{ productId: product, quantity: "5", unit: "each" }],
      sourceEvent: event(),
    },
    request(),
  );
  await assert.rejects(
    r.transfers.dispatch(r.owner, transfer.id, event(), request()),
    "dispatch cannot skip approval/picking",
  );
  await r.transfers.approve(r.owner, transfer.id, event(), request());
  await assert.rejects(r.transfers.get({...r.owner,terminalId:event(),branchId:event()},transfer.id),'terminal-bound identity cannot read unrelated transfer branches');
  const td = await r.transfers.get(r.owner, transfer.id);
  await r.transfers.pick(
    r.sourceStaff,
    transfer.id,
    {
      items: [{ lineId: td.lines[0].id, quantity: "5" }],
      note: "",
      sourceEvent: event(),
    },
    request(),
  );
  assert.equal(
    (await r.queries.dashboard(r.owner, r.branch)).reserved,
    "5.000",
  );
  assert.equal(
    (await r.queries.dashboard(r.owner, r.branch)).available,
    "17.000",
  );
  const dispatched = { sourceEvent: event() };
  await r.transfers.dispatch(
    r.sourceStaff,
    transfer.id,
    dispatched.sourceEvent,
    request(),
  );
  assert.equal(
    (await r.queries.dashboard(r.owner, r.branch)).inTransit,
    "5.000",
  );
  await assert.rejects(
    r.transfers.dispatch(r.sourceStaff, transfer.id, event(), request()),
    "different retry key cannot dispatch again",
  );
  const ready = await r.transfers.get(r.owner, transfer.id),
    allocation = ready.allocations[0],
    destBin = await r.ledger.bin(r.store, r.org, r.destination, "SALES");
  const received = await r.transfers.receive(
    r.destinationStaff,
    transfer.id,
    {
      binId: destBin,
      items: [{ allocationId: allocation.id, good: "3", hold: "1" }],
      note: "One unit missing and one damaged",
      sourceEvent: event(),
    },
    request(),
  );
  assert.equal(received.state, "discrepancy");
  assert.equal(received.remaining, "1.000");
  assert.equal(
    (await r.queries.dashboard(r.owner, r.destination)).available,
    "3.000",
  );
  assert.equal(
    (await r.queries.dashboard(r.owner, r.destination)).held,
    "1.000",
  );
  const loss = await r.controls.transferLoss(
      r.owner,
      transfer.id,
      event(),
      "Verified lost in transit",
      request(),
    ),
    lossApproval = await r.controls.approval(
      r.owner,
      loss.id,
      "adjustment",
      event(),
      request(),
    );
  await assert.rejects(
    r.approvals.decide(r.owner, lossApproval.id, true, request()),
    "self approval denied",
  );
  await r.approvals.decide(r.other, lossApproval.id, true, request());
  await r.controls.post(
    r.owner,
    loss.id,
    "adjustment",
    event(),
    lossApproval.id,
    request(),
  );
  assert.equal(
    (await r.transfers.get(r.owner, transfer.id)).state,
    "completed_with_loss",
  );
  assert.equal(
    (await r.queries.dashboard(r.owner, r.branch)).inTransit,
    "0.000",
  );
  const stock = await r.queries.stock(r.owner, {
      branchId: r.branch,
      q: "",
      limit: 50,
      days: 30,
    }),
    position = stock.items.find((i) => i.lotCode === "EARLY");
  const damaged = await r.controls.move(
    r.sourceStaff,
    {
      branchId: r.branch,
      positionId: position.id,
      quantity: "1",
      reason: "Damaged carton fixture",
      kind: "damage",
      sourceEvent: event(),
    },
    request(),
  );
  assert.ok(damaged.id);
  const damagedStock = (
    await r.queries.stock(r.owner, {
      branchId: r.branch,
      q: "",
      limit: 50,
      days: 30,
    })
  ).items.find((i) => i.kind === "damaged");
  const writeoff = await r.controls.createAdjustment(
    r.owner,
    {
      branchId: r.branch,
      kind: "writeoff",
      reason: "Approved damage disposal",
      items: [{ positionId: damagedStock.id, quantity: "-1" }],
      sourceEvent: event(),
    },
    request(),
  );
  await assert.rejects(
    r.controls.post(
      r.owner,
      writeoff.id,
      "adjustment",
      event(),
      event(),
      request(),
    ),
    "writeoff approval cannot be bypassed",
  );
  const wa = await r.controls.approval(
    r.owner,
    writeoff.id,
    "adjustment",
    event(),
    request(),
  );
  await r.approvals.decide(r.other, wa.id, true, request());
  const writeoffEvent = event();
  const written = await r.controls.post(
    r.owner,
    writeoff.id,
    "adjustment",
    writeoffEvent,
    wa.id,
    request(),
  );
  assert.deepEqual(
    await r.controls.post(
      r.owner,
      writeoff.id,
      "adjustment",
      writeoffEvent,
      wa.id,
      request(),
    ),
    written,
    "writeoff retry is idempotent",
  );
  const bin = await r.ledger.bin(r.store, r.org, r.branch, "SALES"),
    count = await r.controls.createCount(
      r.sourceStaff,
      {
        branchId: r.branch,
        binId: bin,
        kind: "cycle",
        productIds: [product],
        reason: "Cycle count fixture",
        sourceEvent: event(),
      },
      request(),
    ),
    countDoc = await r.controls.get(r.sourceStaff, count.id, "count");
  await r.controls.capture(
    r.sourceStaff,
    count.id,
    {
      items: countDoc.lines.map((l) => ({
        lineId: l.id,
        quantity: l.expected,
      })),
      sourceEvent: event(),
    },
    request(),
  );
  await r.controls.submitCount(r.sourceStaff, count.id, event(), request());
  const ca = await r.controls.approval(
    r.sourceStaff,
    count.id,
    "count",
    event(),
    request(),
  );
  await r.approvals.decide(r.other, ca.id, true, request());
  await r.controls.post(
    r.sourceStaff,
    count.id,
    "count",
    event(),
    ca.id,
    request(),
  );
  const stale = await r.controls.createCount(
      r.sourceStaff,
      {
        branchId: r.branch,
        binId: bin,
        kind: "physical",
        productIds: [product],
        reason: "Stale count fixture",
        sourceEvent: event(),
      },
      request(),
    ),
    staleDoc = await r.controls.get(r.sourceStaff, stale.id, "count");
  await r.controls.capture(
    r.sourceStaff,
    stale.id,
    {
      items: staleDoc.lines.map((l) => ({
        lineId: l.id,
        quantity: l.expected,
      })),
      sourceEvent: event(),
    },
    request(),
  );
  await r.controls.submitCount(r.sourceStaff, stale.id, event(), request());
  await r.store.transaction("sale-after-snapshot", (tx) =>
    r.ledger.issue(
      tx,
      r.owner,
      r.branch,
      [{ productId: product, quantity: "1" }],
      event(),
      request(),
    ),
  );
  await assert.rejects(
    r.controls.approval(r.sourceStaff, stale.id, "count", event(), request()),
    (e) => e.code === "INVENTORY_STALE_SNAPSHOT",
    "stock movement invalidates count instead of overwriting discrepancy",
  );
  await r.replenishment.rule(
    r.owner,
    {
      branchId: r.destination,
      productId: product,
      minimum: "4",
      target: "10",
      sourceBranch: r.branch,
      sourceEvent: event(),
    },
    request(),
  );
  const replenishment = await r.replenishment.request(
    r.destinationStaff,
    { branchId: r.destination, productId: product, sourceEvent: event() },
    request(),
  );
  assert.equal(replenishment.quantity, "7.000");
  assert.equal(
    (
      await r.queries.report(
        r.owner,
        { branchId: r.destination, q: "", limit: 50, days: 30 },
        "low-stock",
      )
    ).length,
    1,
  );
  const found = await r.controls.found(
      r.owner,
      {
        branchId: r.branch,
        productId: product,
        quantity: "2",
        lotCode: "UNVALUED-FOUND",
        expiresOn: null,
        unitCost: null,
        reason: "Found stock awaiting inspection",
        sourceEvent: event(),
      },
      request(),
    ),
    fa = await r.controls.approval(
      r.owner,
      found.id,
      "adjustment",
      event(),
      request(),
    );
  await r.approvals.decide(r.other, fa.id, true, request());
  await r.controls.post(
    r.owner,
    found.id,
    "adjustment",
    event(),
    fa.id,
    request(),
  );
  assert.equal(
    (await r.queries.dashboard(r.owner, r.branch)).unknownCostQuantity,
    "2.000",
    "unknown cost is never fabricated",
  );
  const expiredProduct = await r.product();
  const expiredGrn = await r.receiving.create(
    r.owner,
    {
      branchId: r.branch,
      supplierReference: "EXPIRED-" + event(),
      lines: [
        {
          productId: expiredProduct,
          quantity: "2",
          unit: "each",
          unitCost: "1",
        },
      ],
      sourceEvent: event(),
    },
    request(),
  );
  await r.receiving.approve(r.other, expiredGrn.id, event(), request());
  const expiredDoc = await r.receiving.get(r.owner, expiredGrn.id);
  await assert.rejects(
    r.receiving.receive(
      r.owner,
      expiredGrn.id,
      {
        sourceEvent: event(),
        items: [
          {
            lineId: expiredDoc.lines[0].id,
            quantity: "2",
            lotCode: "EXPIRED",
            expiresOn: future(-2),
            binId: bin,
          },
        ],
      },
      request(),
    ),
    "expired goods cannot enter sellable receiving bin",
  );
  await r.receiving.receive(
    r.owner,
    expiredGrn.id,
    {
      sourceEvent: event(),
      items: [
        {
          lineId: expiredDoc.lines[0].id,
          quantity: "2",
          lotCode: "EXPIRED",
          expiresOn: future(-2),
          binId: await r.ledger.bin(r.store, r.org, r.branch, "QUARANTINE"),
        },
      ],
    },
    request(),
  );
  await assert.rejects(
    r.store.transaction("expired-pick", (tx) =>
      r.ledger.issue(
        tx,
        r.owner,
        r.branch,
        [{ productId: expiredProduct, quantity: "1" }],
        event(),
        request(),
      ),
    ),
    "expired quarantine cannot be sold",
  );

  const fifoProduct = await r.product();
  await r.receive(fifoProduct, "3", {
    lotCode: "FIFO-FIRST",
    expiresOn: future(30),
  });
  await r.receive(fifoProduct, "1", {
    lotCode: "FIFO-SECOND",
    expiresOn: future(2),
  });
  await r.receiving.configureSite(
    r.owner,
    {
      branchId: r.branch,
      isWarehouse: true,
      pickingPolicy: "FIFO",
      sourceEvent: event(),
    },
    request(),
  );
  const fifoSale = event();
  await r.store.transaction("fifo-test", (tx) =>
    r.ledger.issue(
      tx,
      r.owner,
      r.branch,
      [{ productId: fifoProduct, quantity: "1" }],
      fifoSale,
      request(),
    ),
  );
  const [fifoIssued] = await r.store.query(
    "SELECT l.code FROM inventory.movements m JOIN inventory.lots l ON l.id=m.lot_id WHERE m.reference_id=$1",
    [fifoSale],
  );
  assert.equal(
    fifoIssued.code,
    "FIFO-FIRST",
    "FIFO respects site receipt before expiry order",
  );
  const variance = await r.controls.createCount(
    r.sourceStaff,
    {
      branchId: r.branch,
      binId: bin,
      kind: "cycle",
      productIds: [fifoProduct],
      reason: "Verified variance fixture",
      sourceEvent: event(),
    },
    request(),
  );
  const varianceDoc = await r.controls.get(r.sourceStaff, variance.id, "count");
  await r.controls.capture(
    r.sourceStaff,
    variance.id,
    {
      sourceEvent: event(),
      items: varianceDoc.lines.map((line, index) => ({
        lineId: line.id,
        quantity:
          index === 0 ? String(Number(line.expected) - 1) : line.expected,
      })),
    },
    request(),
  );
  await r.controls.submitCount(r.sourceStaff, variance.id, event(), request());
  const va = await r.controls.approval(
    r.sourceStaff,
    variance.id,
    "count",
    event(),
    request(),
  );
  await r.approvals.decide(r.other, va.id, true, request());
  await r.controls.post(
    r.sourceStaff,
    variance.id,
    "count",
    event(),
    va.id,
    request(),
  );
  assert.equal(
    (
      await r.queries.stock(r.owner, {
        branchId: r.branch,
        productId: fifoProduct,
        q: "",
        limit: 50,
        days: 30,
      })
    ).items.reduce((total, row) => total + Number(row.quantity), 0),
    2,
    "approved count variance produces ledger movement",
  );
  await assert.rejects(
    r.receiving.receive(r.other, first.created.id, first.body, request()),
    "another actor cannot replay an inventory command",
  );
  const raceProduct = await r.product();
  await r.receive(raceProduct, "1");
  const raced = await Promise.allSettled([
    r.store.transaction("racer-one", (tx) =>
      r.ledger.issue(
        tx,
        r.owner,
        r.branch,
        [{ productId: raceProduct, quantity: "1" }],
        event(),
        request(),
      ),
    ),
    r.store.transaction("racer-two", (tx) =>
      r.ledger.issue(
        tx,
        r.other,
        r.branch,
        [{ productId: raceProduct, quantity: "1" }],
        event(),
        request(),
      ),
    ),
  ]);
  assert.equal(
    raced.filter((x) => x.status === "fulfilled").length,
    1,
    "only one competing deduction succeeds",
  );
  assert.deepEqual(
    await r.queries.report(
      r.owner,
      { branchId: r.branch, q: "", limit: 50, days: 30 },
      "tieout",
    ),
    [],
    "all source balances tie to ledger",
  );
  assert.deepEqual(
    await r.queries.report(
      r.owner,
      { branchId: r.destination, q: "", limit: 50, days: 30 },
      "tieout",
    ),
    [],
  );
  assert.ok(
    (
      await r.queries.report(
        r.owner,
        { branchId: r.branch, q: "", limit: 50, days: 30 },
        "shrinkage",
      )
    ).length >= 2,
  );
  assert.equal((await r.audit.verify(r.org)).valid, true);
  console.log(
    "PASS (" +
      r.mode +
      "): four migrations, approved GRN/unit receiving, FEFO, source-event replay, projection guards, branch authorization, reservation/transit/partial discrepancy and approved loss, damaged writeoff, stockcounts/stale snapshots, replenishment, unknown valuation, expired quarantine, competing deductions, ledger tieout and audit integrity",
  );
} finally {
  await r.close();
}
