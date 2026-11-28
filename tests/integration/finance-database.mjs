import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { inventoryRuntime } from "./inventory-runtime.mjs";
const native = process.argv.includes("--native");
if (native) {
  const url = process.env.FINANCE_TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.includes("finance_test")) {
    console.error(
      "BLOCKED: disposable FINANCE_TEST_DATABASE_URL containing finance_test and inventory_test required",
    );
    process.exit(2);
  }
  process.env.INVENTORY_TEST_DATABASE_URL = url;
}
const r = await inventoryRuntime(native),
  event = () => randomUUID(),
  request = () => randomUUID(),
  base = () => ({ sourceEvent: event(), branchId: r.branch }),
  today = new Date().toISOString().slice(0, 10),
  year = today.slice(0, 4),
  past = new Date(Date.now() - 86400000).toISOString();
const { FinanceService } =
    await import("../../apps/api/dist/finance/service.js"),
  { FinanceQueries } = await import("../../apps/api/dist/finance/queries.js"),
  { CommerceRules } = await import("../../apps/api/dist/commerce/rules.js"),
  { CommerceManagement } =
    await import("../../apps/api/dist/commerce/management.js"),
  { PosAccess } = await import("../../apps/api/dist/pos/access.js"),
  { CatalogService } =
    await import("../../apps/api/dist/pos/catalog.service.js"),
  { CheckoutService } =
    await import("../../apps/api/dist/pos/checkout.service.js"),
  { RefundsService } =
    await import("../../apps/api/dist/pos/refunds.service.js"),
  { PaymentRegistry } = await import("../../apps/api/dist/pos/payments.js");
const finance = new FinanceService(r.access),
  rules = new CommerceRules(),
  commerce = new CommerceManagement(r.access, rules),
  queries = new FinanceQueries(r.access, rules),
  posAccess = new PosAccess(r.auth),
  catalog = new CatalogService(posAccess),
  checkout = new CheckoutService(
    posAccess,
    r.approvals,
    new PaymentRegistry(),
    r.ledger,
  ),
  refunds = new RefundsService(checkout);
try {
  const mappings = [],
    accounts = {};
  for (const role of [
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
  ]) {
    const category =
        role === "revenue"
          ? "revenue"
          : ["cogs", "variance"].includes(role)
            ? "expense"
            : ["output_tax", "grni", "payable"].includes(role)
              ? "liability"
              : "asset",
      control = ["cash", "cash_clearing", "supplier_settlement"].includes(role)
        ? "cash"
        : role === "inventory"
          ? "inventory"
          : role === "payable"
            ? "payable"
            : ["output_tax", "input_tax"].includes(role)
              ? "tax"
              : "none";
    const account = await finance.account(
      r.owner,
      { ...base(), code: role, name: "Fixture " + role, category, control },
      request(),
    );
    accounts[role] = account.id;
    mappings.push({ role, accountId: account.id });
  }
  const period = await finance.period(
    r.owner,
    {
      ...base(),
      name: "Fixture fiscal year",
      startsOn: year + "-01-01",
      endsOn: year + "-12-31",
    },
    request(),
  );
  await finance.profile(
    r.owner,
    { ...base(), enabled: true, startsAt: past, mappings },
    request(),
  );
  const product = await r.product();
  await catalog.setBranchCatalog(r.owner, r.branch, product, true, request());
  await catalog.price(
    r.owner,
    {
      branchId: r.branch,
      productId: product,
      price: "100",
      taxBps: 0,
      taxInclusive: false,
    },
    request(),
  );
  await r.receive(product, "20", { unitCost: "4" });
  await commerce.configure(
    r.owner,
    "tax",
    {
      ...base(),
      productId: product,
      code: "TEST-ONLY",
      version: 1,
      rateBps: 1750,
      inclusive: false,
      startsAt: past,
      legalReference: "Test configuration only; no legal rate assertion",
    },
    request(),
  );
  const customer = await catalog.customer(
    r.owner,
    { name: "Loyalty SQL fixture", memberCode: "MEM-" + event(), phone: null },
    request(),
  );
  await commerce.configure(
    r.owner,
    "loyalty-policy",
    {
      ...base(),
      version: 1,
      startsAt: past,
      spendPerPoint: "10",
      redemptionValue: "1",
      maxRedemptionBps: 5000,
      expiryDays: 30,
      retentionDays: 365,
      tiers: [{ name: "Base", minimumSpend: "0", multiplier: 1 }],
    },
    request(),
  );
  await commerce.configure(
    r.owner,
    "member",
    {
      ...base(),
      customerId: customer.id,
      consent: true,
      consentReference: "Explicit integration fixture consent",
    },
    request(),
  );
  const terminal = event();
  await r.store.query(
    'INSERT INTO public."Terminal"(id,"organizationId","branchId",code,"updatedAt") VALUES($1,$2,$3,$4,now())',
    [terminal, r.org, r.branch, "FIN-TEST"],
  );
  const shift = await checkout.open(
    r.owner,
    { terminalId: terminal, openingFloat: "1000", idempotencyKey: event() },
    request(),
  );
  const basket = (quantity = "1", redeemPoints = "0") => ({
    terminalId: terminal,
    shiftId: shift.id,
    heldId: null,
    customerId: customer.id,
    coupon: "",
    redeemPoints,
    lines: [{ productId: product, quantity, discountBps: 0 }],
  });
  const sale = async (body) => {
    const quote = await checkout.quote(r.owner, body),
      input = {
        quoteId: quote.id,
        idempotencyKey: event(),
        tenders: [{ method: "cash", amount: Number(quote.total).toFixed(2) }],
      };
    const receipt = await checkout.checkout(r.owner, input, request());
    assert.deepEqual(
      await checkout.checkout(r.owner, input, request()),
      receipt,
    );
    return receipt;
  };
  const first = await sale(basket("2"));
  assert.equal(first.total, "235.0000");
  assert.equal(first.tax, "35.0000", "positive tax must be retained on the sale");
  assert.equal(
    (await rules.balance(r.store, r.org, customer.id)).available,
    "23",
  );
  const second = await sale(basket("1", "5"));
  assert.equal(second.total, "111.6300");
  assert.ok(Number(second.tax) > 0, "discount/redemption sale retains positive tax");
  assert.equal(
    (await rules.balance(r.store, r.org, customer.id)).available,
    "29",
  );
  const doRefund = async (receipt, quantity) => {
    const line = receipt.lines[0];
    const quote = await refunds.quote(r.owner, {
      terminalId: terminal,
      shiftId: shift.id,
      saleId: receipt.id,
      items: [{ lineId: line.id, quantity }],
      reason: "SQL authorized return",
      restock: true,
    });
    const approval = await refunds.approval(r.owner, quote.id, request());
    await r.approvals.decide(r.other, approval.id, true, request());
    const input = {
      quoteId: quote.id,
      idempotencyKey: event(),
      approvalId: approval.id,
    };
    const result = await refunds.commit(r.owner, input, request());
    assert.deepEqual(await refunds.commit(r.owner, input, request()), result);
    return result;
  };
  await doRefund(second, "1");
  assert.equal(
    (await rules.balance(r.store, r.org, customer.id)).available,
    "23",
  );
  await doRefund(first, "1");
  await doRefund(first, "1");
  const taxReconciliation = await r.store.query(
    `SELECT COALESCE((SELECT sum(s.tax) FROM retail.sales s WHERE s.organization_id=$1 AND s.branch_id=$2),0)::numeric(18,4)::text AS sale_tax,
            COALESCE((SELECT sum(round((sl.snapshot->>'tax')::numeric*(item->>'quantity')::numeric/sl.quantity,4))
              FROM retail.refunds r JOIN retail.sales s ON s.id=r.sale_id
              CROSS JOIN LATERAL jsonb_array_elements(r.snapshot->'items') item
              JOIN retail.sale_lines sl ON sl.id=(item->>'lineId')::uuid
              WHERE s.organization_id=$1 AND s.branch_id=$2),0)::numeric(18,4)::text AS refunded_tax`,
    [r.org, r.branch],
  );
  assert.notEqual(taxReconciliation[0].sale_tax, "0.0000", "sales must include positive tax");
  assert.equal(taxReconciliation[0].sale_tax, taxReconciliation[0].refunded_tax, "full refunds must reverse the exact positive tax captured on sales");
  console.log("FINANCE_POSITIVE_TAX_RECONCILIATION_PASS", JSON.stringify(taxReconciliation[0]));
  assert.equal(
    (await rules.balance(r.store, r.org, customer.id)).available,
    "0",
  );
  await commerce.configure(
    r.owner,
    "pricing-policy",
    { ...base(), maxAutoDiscountBps: 1000, allowCouponStack: true },
    request(),
  );
  await commerce.configure(
    r.owner,
    "campaign",
    {
      ...base(),
      name: "Fixture BOGO",
      version: 1,
      priority: 10,
      stackGroup: "fixture",
      stackable: false,
      startsAt: past,
      endsAt: new Date(Date.now() + 86400000).toISOString(),
      definition: { kind: "bogo", products: [product], buy: 1, free: 1 },
    },
    request(),
  );
  await r.store.query(
    "UPDATE identity.approval_policies SET threshold=99999 WHERE organization_id=$1 AND action='pos.price_overrides.create'",
    [r.org],
  );
  const offer = await checkout.quote(r.owner, basket("2"));
  assert.equal(offer.approvalRequired, true);
  await assert.rejects(
    checkout.checkout(
      r.owner,
      {
        quoteId: offer.id,
        idempotencyKey: event(),
        tenders: [{ method: "cash", amount: Number(offer.total).toFixed(2) }],
      },
      request(),
    ),
    "maximum discount cannot bypass authorization",
  );
  const oa = await checkout.approval(r.owner, offer.id, request());
  await r.approvals.decide(r.other, oa.id, true, request());
  await checkout.checkout(
    r.owner,
    {
      quoteId: offer.id,
      idempotencyKey: event(),
      approvalId: oa.id,
      tenders: [{ method: "cash", amount: Number(offer.total).toFixed(2) }],
    },
    request(),
  );
  const unbalanced = {
    ...base(),
    date: today,
    sourceRef: "Expense evidence " + event(),
    description: "Unbalanced fixture",
    flow: "operating",
    lines: [
      { accountId: accounts.variance, debit: "10", credit: "0" },
      { accountId: accounts.cash, debit: "0", credit: "9" },
    ],
  };
  await assert.rejects(finance.journal(r.owner, unbalanced, request()));
  const journal = await finance.journal(
    r.owner,
    {
      ...unbalanced,
      sourceEvent: event(),
      lines: [
        { accountId: accounts.variance, debit: "10", credit: "0" },
        { accountId: accounts.cash, debit: "0", credit: "10" },
      ],
    },
    request(),
  );
  await assert.rejects(finance.post(r.owner, journal.id, base(), request()));
  await finance.post(r.other, journal.id, base(), request());
  await assert.rejects(
    r.store.query("UPDATE finance.lines SET debit=1 WHERE journal_id=$1", [
      journal.id,
    ]),
  );
  const reverse = await finance.reverse(
    r.owner,
    journal.id,
    { ...base(), date: today, reason: "Documented correction" },
    request(),
  );
  await finance.post(r.other, reverse.id, base(), request());
  await assert.rejects(
    finance.reverse(
      r.owner,
      journal.id,
      { ...base(), date: today, reason: "Cannot reverse twice" },
      request(),
    ),
  );
  const ar = await finance.account(
    r.owner,
    {
      ...base(),
      code: "AR",
      name: "Authorized customer receivable",
      category: "asset",
      control: "receivable",
    },
    request(),
  );
  await finance.credit(
    r.owner,
    { ...base(), customerId: customer.id, limit: "50", active: true },
    request(),
  );
  const arDoc = await finance.journal(
    r.owner,
    {
      ...base(),
      date: today,
      sourceRef: "AR invoice " + event(),
      description: "Customer credit fixture",
      flow: "noncash",
      lines: [
        { accountId: ar.id, customerId: customer.id, debit: "30", credit: "0" },
        { accountId: ar.id, customerId: customer.id, debit: "30", credit: "0" },
        { accountId: accounts.revenue, debit: "0", credit: "60" },
      ],
    },
    request(),
  );
  await assert.rejects(finance.post(r.other, arDoc.id, base(), request()));
  await finance.cancel(
    r.owner,
    arDoc.id,
    { ...base(), reason: "Over limit" },
    request(),
  );
  await finance.periodAction(
    r.owner,
    period.id,
    "close",
    { ...base(), reason: "Verified close fixture" },
    request(),
  );
  await assert.rejects(
    finance.journal(
      r.owner,
      { ...unbalanced, sourceEvent: event() },
      request(),
    ),
  );
  const closedQuote = await checkout.quote(r.owner, basket("1"));
  const before = (await r.queries.dashboard(r.owner, r.branch)).available;
  await assert.rejects(
    checkout.checkout(
      r.owner,
      {
        quoteId: closedQuote.id,
        idempotencyKey: event(),
        tenders: [
          { method: "cash", amount: Number(closedQuote.total).toFixed(2) },
        ],
      },
      request(),
    ),
    "closed period rolls back sale/stock",
  );
  assert.equal(
    (await r.queries.dashboard(r.owner, r.branch)).available,
    before,
  );
  const reopen = await finance.periodAction(
    r.owner,
    period.id,
    "reopen",
    { ...base(), reason: "Reopen with independent review" },
    request(),
  );
  await assert.rejects(
    finance.periodAction(
      r.owner,
      reopen.id,
      "decide",
      { ...base(), approved: true, reason: "Self approval denied" },
      request(),
    ),
  );
  await finance.periodAction(
    r.other,
    reopen.id,
    "decide",
    { ...base(), approved: true, reason: "Reviewed correction window" },
    request(),
  );
  const [counts] = await r.store.query(
    "SELECT count(*)::int AS count FROM finance.journals WHERE state='posted'",
  );
  assert.ok(counts.count >= 9);
  assert.deepEqual(
    await r.store.query(
      "SELECT j.id FROM finance.journals j JOIN finance.lines l ON l.journal_id=j.id WHERE j.state='posted' GROUP BY j.id HAVING sum(debit)<>sum(credit)",
    ),
    [],
  );
  const q = {
    branchId: r.branch,
    from: year + "-01-01",
    to: year + "-12-31",
    q: "",
    page: 1,
    limit: 25,
  };
  for (const type of [
    "trial-balance",
    "profit-loss",
    "balance-sheet",
    "cash-flow",
    "reconciliation",
    "source-gaps",
    "receivables",
  ])
    await queries.report(r.owner, type, q);
  assert.deepEqual(await queries.report(r.owner, "source-gaps", q), []);
  await assert.rejects(queries.report(r.destinationStaff, "trial-balance", q));
  assert.equal((await r.audit.verify(r.org)).valid, true);
  console.log(
    "PASS (" +
      r.mode +
      "): finance and branch-catalog migrations, source-balanced sales/tax/COGS/inventory, refund rounding and loyalty reversals, campaign authorization, idempotency, immutable journals, independent reversal, AR limits, fiscal close rollback/reopen, reports and audit",
  );
} finally {
  await r.close();
}
