// Domain integration: real services and SQL. Embedded mode is not native/HTTP acceptance.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { randomUUID, randomBytes, generateKeyPairSync } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
const apiRequire = createRequire(
  new URL("../../apps/api/package.json", import.meta.url),
);
apiRequire("reflect-metadata");
for (const name of [
  "IDENTITY_CSRF_KEY",
  "IDENTITY_MFA_KEY",
  "IDENTITY_AUDIT_KEY",
])
  process.env[name] = randomBytes(32).toString("hex");
process.env.NODE_ENV = "test";
let database,
  mode = "embedded PostgreSQL";
if (process.argv.includes("--native")) {
  const url = process.env.POS_TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.includes("pos_test")) {
    console.error(
      "BLOCKED: a disposable POS_TEST_DATABASE_URL with pos_test in its database name is required",
    );
    process.exit(2);
  }
  const result = spawnSync("pnpm", ["db:migrate"], {
    shell: process.platform === "win32",
    env: { ...process.env, DATABASE_URL: url },
    stdio: "inherit",
  });
  if (result.status !== 0) process.exit(1);
  const require = createRequire(
      new URL("../../apps/api/package.json", import.meta.url),
    ),
    { Client } = require("pg");
  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 3000,
  });
  await client.connect();
  database = {
    query: (text, values) => client.query(text, values),
    transaction: async (work) => {
      await client.query("BEGIN");
      try {
        const value = await work(database);
        await client.query("COMMIT");
        return value;
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      }
    },
    close: () => client.end(),
  };
  mode = "native PostgreSQL";
} else {
  const entry = readdirSync("node_modules/.pnpm").find((n) =>
    n.startsWith("@electric-sql+pglite@0.4.3"),
  );
  if (!entry)
    throw new Error("Pinned embedded SQL diagnostic dependency unavailable");
  const { PGlite } = await import(
    pathToFileURL(
      resolve(
        "node_modules/.pnpm",
        entry,
        "node_modules/@electric-sql/pglite/dist/index.js",
      ),
    ).href
  );
  database = new PGlite();
  for (const folder of [
    "202610290001_foundation",
    "202610290002_identity",
    "202610290003_checkout",
    "202610300004_inventory",
    "202610300005_procurement",
    "202610300006_finance_commerce",
    "202611010008_categories",
    "202611020011_branch_catalog",
    "202611020012_product_master",
    "202611020013_product_requests",
    "202611020014_product_request_history",
  ])
    await database.exec(
      readFileSync("database/migrations/" + folder + "/migration.sql", "utf8"),
    );
}
const adapt = (db) => ({
  query: async (text, values = []) => (await db.query(text, values)).rows,
});
const store = {
  ...adapt(database),
  transaction: (_scope, work) => database.transaction((tx) => work(adapt(tx))),
};
const { Audit } = await import("../../apps/api/dist/identity/audit.js"),
  { AuthService } =
    await import("../../apps/api/dist/identity/auth.service.js"),
  { Approvals } = await import("../../apps/api/dist/identity/approvals.js"),
  { seedIdentity } = await import("../../apps/api/dist/identity/bootstrap.js");
const { PosAccess } = await import("../../apps/api/dist/pos/access.js"),
  { CatalogService } =
    await import("../../apps/api/dist/pos/catalog.service.js"),
  { CheckoutService } =
    await import("../../apps/api/dist/pos/checkout.service.js"),
  { RefundsService } =
    await import("../../apps/api/dist/pos/refunds.service.js"),
  { PaymentRegistry } = await import("../../apps/api/dist/pos/payments.js"),
  { permissionCodes } = await import("../../apps/api/dist/identity/catalog.js");
const { InventoryLedger } =
  await import("../../apps/api/dist/inventory/ledger.js");
const { InventoryAccess } =
  await import("../../apps/api/dist/inventory/access.js");
const { ReceivingService } =
  await import("../../apps/api/dist/inventory/receiving.js");
const audit = new Audit(store),
  auth = new AuthService(store, null, audit, null, null),
  approvals = new Approvals(auth),
  access = new PosAccess(auth),
  catalog = new CatalogService(access),
  checkout = new CheckoutService(
    access,
    approvals,
    new PaymentRegistry(),
    new InventoryLedger(),
  ),
  refunds = new RefundsService(checkout);
const receiving = new ReceivingService(
  new InventoryAccess(auth),
  checkout.inventory,
);
async function receiveFixture(actor, input, requestId) {
  const [product] = (
    await database.query("SELECT unit FROM retail.products WHERE id=$1", [
      input.productId,
    ])
  ).rows;
  const doc = await receiving.create(
    actor,
    {
      branchId: input.branchId,
      supplierReference: input.reference + " " + input.idempotencyKey,
      sourceEvent: input.idempotencyKey,
      lines: [
        {
          productId: input.productId,
          quantity: input.quantity,
          unit: product.unit,
          unitCost: "1.0000",
        },
      ],
    },
    requestId,
  );
  await receiving.approve(supervisor, doc.id, randomUUID(), requestId);
  const details = await receiving.get(actor, doc.id);
  const bin = await checkout.inventory.bin(
    adapt(database),
    org,
    input.branchId,
    "SALES",
  );
  return receiving.receive(
    actor,
    doc.id,
    {
      sourceEvent: randomUUID(),
      items: [
        {
          lineId: details.lines[0].id,
          quantity: input.quantity,
          lotCode: "TEST-" + input.idempotencyKey,
          expiresOn: null,
          binId: bin,
        },
      ],
    },
    requestId,
  );
}
const org = randomUUID(),
  branch = randomUUID(),
  otherBranch = randomUUID(),
  zeroStockBranch = randomUUID(),
  terminal = randomUUID(),
  otherTerminal = randomUUID(),
  zeroStockTerminal = randomUUID(),
  suffix = randomBytes(5).toString("hex");
const context = () => ({
  organizationId: org,
  userId: randomUUID(),
  sessionId: randomUUID(),
  deviceId: randomUUID(),
  branchId: null,
  terminalId: null,
  permissions: permissionCodes,
  globalPermissions: permissionCodes,
  mfaVerified: true,
  mfaRequired: true,
  stepUpAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
  displayName: "POS integration fixture",
});
const cashier = context(),
  supervisor = context();
try {
  await database.query(
    'INSERT INTO public."Organization"(id,code,name,"updatedAt") VALUES($1,$2,$2,now())',
    [org, "POS_" + suffix],
  );
  await seedIdentity(adapt(database), org);
  for (const [id, code] of [
    [branch, "POS_A_" + suffix],
    [otherBranch, "POS_B_" + suffix],
    [zeroStockBranch, "POS_C_" + suffix],
  ])
    await database.query(
      'INSERT INTO public."Branch"(id,"organizationId",code,name,"updatedAt") VALUES($1,$2,$3,$3,now())',
      [id, org, code],
    );
  await database.query(
    'INSERT INTO public."Terminal"(id,"organizationId","branchId",code,"updatedAt") VALUES($1,$2,$3,$4,now())',
    [terminal, org, branch, "TILL"],
  );
  for (const [id, branchId, code] of [[otherTerminal, otherBranch, "TILL-B"], [zeroStockTerminal, zeroStockBranch, "TILL-C"]])
    await database.query(
      'INSERT INTO public."Terminal"(id,"organizationId","branchId",code,"updatedAt") VALUES($1,$2,$3,$4,now())',
      [id, org, branchId, code],
    );
  const role = (
    await database.query(
      'SELECT id FROM public."Role" WHERE "organizationId"=$1 AND code=$2',
      [org, "system-owner"],
    )
  ).rows[0];
  for (const p of [cashier, supervisor]) {
    await database.query(
      'INSERT INTO public."User"(id,"organizationId",email,"displayName","updatedAt") VALUES($1,$2,$3,$4,now())',
      [p.userId, org, p.userId + "@example.invalid", "POS fixture"],
    );
    await database.query(
      "INSERT INTO identity.user_role_assignments(id,organization_id,user_id,role_id) VALUES($1,$2,$3,$4)",
      [randomUUID(), org, p.userId, role.id],
    );
    await database.query(
      "INSERT INTO identity.trusted_devices(id,organization_id,owner_id,name,kind,token_hash) VALUES($1,$2,$3,'Fixture browser','browser',$4)",
      [p.deviceId, org, p.userId, randomBytes(32).toString("hex")],
    );
    await database.query(
      "INSERT INTO identity.user_sessions(id,organization_id,user_id,device_id,access_hash,refresh_hash,csrf_hash,expires_at,access_expires_at,mfa_verified,step_up_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '1 hour',now()+interval '10 minutes',true,now())",
      [
        p.sessionId,
        org,
        p.userId,
        p.deviceId,
        ...Array.from({ length: 3 }, () => randomBytes(32).toString("hex")),
      ],
    );
  }
  const requestId = () => randomUUID();
  const item = await catalog.product(
    cashier,
    {
      sku: "EACH_" + suffix,
      name: "Unit SQL fixture",
      unit: "each",
      plu: "PLU_" + suffix,
      barcodes: ["BC_" + suffix],
    },
    requestId(),
  );
  const weighed = await catalog.product(
    cashier,
    {
      sku: "KG_" + suffix,
      name: "Weighted SQL fixture",
      unit: "kg",
      plu: null,
      barcodes: [],
    },
    requestId(),
  );
  await catalog.setBranchCatalog(cashier, branch, item.id, true, requestId());
  await catalog.setBranchCatalog(cashier, branch, weighed.id, true, requestId());
  const initialCatalogStates = await database.query("SELECT branch_id,active FROM retail.branch_catalog WHERE organization_id=$1 AND product_id=$2 ORDER BY branch_id", [org, item.id]);
  assert.equal(initialCatalogStates.rows.filter((row) => row.active).length, 1, "new product is active only after explicit branch activation");
  await catalog.price(cashier, { branchId: otherBranch, productId: item.id, price: "100", taxBps: 0, taxInclusive: true }, requestId());
  await assert.rejects(catalog.search({ ...cashier, branchId: otherBranch }, { terminalId: otherTerminal, q: "", limit: 24 }, "BC_" + suffix), "inactive branch does not expose product");
  await catalog.setBranchCatalog(cashier, zeroStockBranch, item.id, true, requestId());
  await catalog.price(cashier, { branchId: zeroStockBranch, productId: item.id, price: "100", taxBps: 0, taxInclusive: true }, requestId());
  const zeroStockRows = (await catalog.search({ ...cashier, branchId: zeroStockBranch }, { terminalId: zeroStockTerminal, q: "", limit: 24 }, "BC_" + suffix)).items;
  assert.equal(zeroStockRows[0]?.stock, "0", "active zero-stock branch exposes item with zero availability for policy enforcement");
  const signing = generateKeyPairSync("ed25519");
  process.env.OFFLINE_SIGNING_PRIVATE_KEY = signing.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  process.env.OFFLINE_SIGNING_PUBLIC_KEY = signing.publicKey.export({ format: "pem", type: "spki" }).toString();
  process.env.OFFLINE_SIGNING_KEY_ID = "branch-catalog-test";
  const { BranchSyncService } = await import("../../apps/api/dist/sync/service.js");
  const { verifyOfflineEnvelope } = await import("../../apps/api/dist/sync/offline-security.js");
  const sync = new BranchSyncService(store);
  for (const [branchId, expected] of [[branch, true], [otherBranch, false], [zeroStockBranch, true]]) {
    const result = await sync.snapshot(cashier, branchId);
    const payload = verifyOfflineEnvelope(result.snapshot, signing.publicKey, "catalog-snapshot", Date.now(), org, branchId);
    assert.equal(payload.products.some((row) => row.id === item.id), expected, "signed snapshot respects branch activation");
  }
  for (const [id, price, quantity] of [
    [item.id, "100", "2"],
    [weighed.id, "200", "1.500"],
  ]) {
    await catalog.price(
      cashier,
      { branchId: branch, productId: id, price, taxBps: 0, taxInclusive: true },
      requestId(),
    );
    await receiveFixture(
      cashier,
      {
        branchId: branch,
        productId: id,
        quantity,
        reference: "explicit test fixture",
        idempotencyKey: randomUUID(),
      },
      requestId(),
    );
  }
  assert.equal(
    (
      await catalog.search(
        cashier,
        { terminalId: terminal, q: "", limit: 24 },
        "BC_" + suffix,
      )
    ).items[0].id,
    item.id,
    "barcode lookup uses persisted mapping",
  );
  assert.equal(
    (
      await catalog.search(
        cashier,
        { terminalId: terminal, q: "", limit: 24 },
        "PLU_" + suffix,
      )
    ).items[0].id,
    item.id,
    "PLU lookup",
  );
  await assert.rejects(
    catalog.search(
      {
        ...cashier,
        branchId: otherBranch,
        permissions: ["pos.sales.create"],
        globalPermissions: [],
      },
      { terminalId: terminal, q: "", limit: 24 },
    ),
    "cross-branch catalog denied",
  );
  const shift = await checkout.open(
    cashier,
    {
      terminalId: terminal,
      openingFloat: "1000",
      idempotencyKey: randomUUID(),
    },
    requestId(),
  );
  const customer = await catalog.customer(
    cashier,
    { name: "SQL customer fixture", memberCode: "MEM_" + suffix, phone: null },
    requestId(),
  );
  await database.query(
    "INSERT INTO retail.loyalty_policy(organization_id,spend_per_point) VALUES($1,100)",
    [org],
  );
  const basket = {
    terminalId: terminal,
    shiftId: shift.id,
    heldId: null,
    customerId: customer.id,
    coupon: "",
    lines: [
      { productId: item.id, quantity: "1", discountBps: 0 },
      { productId: weighed.id, quantity: "0.375", discountBps: 0 },
    ],
  };
  const quote = await checkout.quote(cashier, basket);
  assert.equal(quote.total, "175.0000");
  const command = {
    quoteId: quote.id,
    tenders: [{ method: "cash", amount: "200" }],
    idempotencyKey: randomUUID(),
  };
  const receipt = await checkout.checkout(cashier, command, requestId());
  assert.equal(receipt.change, "25.0000");
  assert.equal(
    (await checkout.checkout(cashier, command, requestId())).id,
    receipt.id,
    "duplicate submission returns original receipt",
  );
  await assert.rejects(
    checkout.checkout(
      cashier,
      { ...command, tenders: [{ method: "cash", amount: "300" }] },
      requestId(),
    ),
    "same idempotency key cannot change payload",
  );
  assert.equal(
    (await checkout.recover(cashier, command.idempotencyKey)).status,
    "committed",
  );
  const counterBefore = (
    await database.query(
      "SELECT sequence::text FROM retail.receipt_counters WHERE branch_id=$1",
      [branch],
    )
  ).rows[0].sequence;
  const tooMany = await checkout.quote(cashier, {
    ...basket,
    lines: [{ productId: item.id, quantity: "9", discountBps: 0 }],
  });
  await assert.rejects(
    checkout.checkout(
      cashier,
      {
        quoteId: tooMany.id,
        tenders: [{ method: "cash", amount: "1000" }],
        idempotencyKey: randomUUID(),
      },
      requestId(),
    ),
    "insufficient stock rolls back sale",
  );
  assert.equal(
    (
      await database.query(
        "SELECT sequence::text FROM retail.receipt_counters WHERE branch_id=$1",
        [branch],
      )
    ).rows[0].sequence,
    counterBefore,
    "failed sale does not allocate a receipt",
  );
  await receiveFixture(
    cashier,
    {
      branchId: branch,
      productId: item.id,
      quantity: "5",
      reference: "fixture replenishment",
      idempotencyKey: randomUUID(),
    },
    requestId(),
  );
  await catalog.coupon(
    cashier,
    {
      branchId: branch,
      code: "ONCE_" + suffix,
      kind: "fixed",
      value: "10",
      minimum: "0",
      usageLimit: 1,
      startsAt: new Date(Date.now() - 60000).toISOString(),
      endsAt: new Date(Date.now() + 3600000).toISOString(),
    },
    requestId(),
  );
  const one = {
      ...basket,
      lines: [{ productId: item.id, quantity: "1", discountBps: 0 }],
    },
    couponBasket = { ...one, coupon: "ONCE_" + suffix };
  const couponA = await checkout.quote(cashier, couponBasket),
    couponB = await checkout.quote(cashier, couponBasket);
  const second = await checkout.checkout(
    cashier,
    {
      quoteId: couponA.id,
      tenders: [{ method: "cash", amount: "90" }],
      idempotencyKey: randomUUID(),
    },
    requestId(),
  );
  await assert.rejects(
    checkout.checkout(
      cashier,
      {
        quoteId: couponB.id,
        tenders: [{ method: "cash", amount: "90" }],
        idempotencyKey: randomUUID(),
      },
      requestId(),
    ),
    "coupon usage is atomic",
  );
  const held = await checkout.hold(
    cashier,
    { basket: one, label: "SQL held fixture", idempotencyKey: randomUUID() },
    requestId(),
  );
  await checkout.resume(cashier, held.id, requestId());
  assert.ok(
    (await checkout.held(cashier)).some((row) => row.id === held.id),
    "resume cannot lose a held basket before settlement",
  );
  const discounted = await checkout.quote(cashier, {
    ...one,
    heldId: held.id,
    lines: [{ productId: item.id, quantity: "1", discountBps: 1000 }],
  });
  assert.equal(discounted.approvalRequired, true);
  await assert.rejects(
    checkout.checkout(
      cashier,
      {
        quoteId: discounted.id,
        tenders: [{ method: "cash", amount: "90" }],
        idempotencyKey: randomUUID(),
      },
      requestId(),
    ),
    "discount approval enforced",
  );
  const approval = await checkout.approval(cashier, discounted.id, requestId());
  await assert.rejects(
    approvals.decide(cashier, approval.id, true, requestId()),
    "self-approval denied",
  );
  await approvals.decide(supervisor, approval.id, true, requestId());
  const third = await checkout.checkout(
    cashier,
    {
      quoteId: discounted.id,
      tenders: [
        { method: "cash", amount: "40" },
        { method: "cash", amount: "50" },
      ],
      approvalId: approval.id,
      idempotencyKey: randomUUID(),
    },
    requestId(),
  );
  assert.equal(third.total, "90.0000");
  assert.equal(
    (await checkout.held(cashier)).length,
    0,
    "held basket consumed atomically with sale",
  );
  assert.equal(
    new Set([receipt.receiptNumber, second.receiptNumber, third.receiptNumber])
      .size,
    3,
    "unique receipt numbering",
  );
  const cardQuote = await checkout.quote(cashier, one),
    attempt = await checkout.attempt(
      cashier,
      {
        quoteId: cardQuote.id,
        method: "card",
        amount: "100",
        idempotencyKey: randomUUID(),
      },
      requestId(),
    );
  assert.equal(attempt.status, "unavailable");
  await assert.rejects(
    checkout.checkout(
      cashier,
      {
        quoteId: cardQuote.id,
        tenders: [{ method: "card", amount: "100", attemptId: attempt.id }],
        idempotencyKey: randomUUID(),
      },
      requestId(),
    ),
    "unavailable card attempt cannot settle sale",
  );
  const canceledKey = randomUUID();
  assert.equal(
    (await checkout.recover(cashier, canceledKey)).status,
    "canceled",
  );
  await assert.rejects(
    checkout.checkout(
      cashier,
      {
        quoteId: cardQuote.id,
        tenders: [{ method: "cash", amount: "100" }],
        idempotencyKey: canceledKey,
      },
      requestId(),
    ),
    "recovery tombstone prevents a late request from committing",
  );
  for (const items of [
    receipt.lines.map((l) => ({
      lineId: l.id,
      quantity: l.unit === "each" ? "1" : "0.125",
    })),
    receipt.lines
      .filter((l) => l.unit === "kg")
      .map((l) => ({ lineId: l.id, quantity: "0.250" })),
  ]) {
    const rq = await refunds.quote(cashier, {
      saleId: receipt.id,
      terminalId: terminal,
      shiftId: shift.id,
      items,
      reason: "SQL return fixture",
      restock: true,
    });
    const approved = await refunds.approval(cashier, rq.id, requestId());
    await approvals.decide(supervisor, approved.id, true, requestId());
    const command = {
      quoteId: rq.id,
      approvalId: approved.id,
      idempotencyKey: randomUUID(),
    };
    const result = await refunds.commit(cashier, command, requestId());
    assert.equal(
      (await refunds.commit(cashier, command, requestId())).id,
      result.id,
      "duplicate refund cannot pay twice",
    );
  }
  await assert.rejects(
    refunds.quote(cashier, {
      saleId: receipt.id,
      terminalId: terminal,
      shiftId: shift.id,
      items: [{ lineId: receipt.lines[0].id, quantity: "1" }],
      reason: "Over-return fixture",
      restock: true,
    }),
    "return quantity limits",
  );
  assert.equal(
    (
      await database.query(
        "SELECT points::text FROM retail.customers WHERE id=$1",
        [customer.id],
      )
    ).rows[0].points,
    "0",
    "full refund reverses original points",
  );
  await checkout.cash(
    cashier,
    shift.id,
    {
      kind: "in",
      amount: "100",
      reason: "Test cash in",
      idempotencyKey: randomUUID(),
    },
    requestId(),
  );
  await checkout.cash(
    cashier,
    shift.id,
    {
      kind: "out",
      amount: "50",
      reason: "Test cash out",
      idempotencyKey: randomUUID(),
    },
    requestId(),
  );
  const balance = await checkout.reconciliation(cashier, shift.id);
  assert.equal(balance.expectedCash, "1230.0000");
  const closed = await checkout.close(
    cashier,
    shift.id,
    {
      countedCash: "1220",
      reason: "Explicit test variance",
      idempotencyKey: randomUUID(),
    },
    requestId(),
  );
  assert.equal(closed.variance, "-10.0000");
  await assert.rejects(
    checkout.quote(cashier, one),
    "closed shift cannot sell",
  );
  assert.equal(
    (await audit.verify(org)).valid,
    true,
    "retail audit chain verifies",
  );
  const ambiguous = await catalog.product(
    cashier,
    {
      sku: "BC_" + suffix,
      name: "Ambiguity test fixture",
      unit: "each",
      plu: null,
      barcodes: [],
    },
    requestId(),
  );
  await catalog.price(
    cashier,
    {
      branchId: branch,
      productId: ambiguous.id,
      price: "1",
      taxBps: 0,
      taxInclusive: true,
    },
    requestId(),
  );
  await catalog.setBranchCatalog(cashier, branch, ambiguous.id, true, requestId());
  await assert.rejects(
    catalog.search(
      cashier,
      { terminalId: terminal, q: "", limit: 1 },
      "BC_" + suffix,
    ),
    (error) => error.code === "POS_LOOKUP_AMBIGUOUS",
    "ambiguous barcode/SKU lookup must never silently select a product",
  );
  console.log(
    "PASS (" +
      mode +
      "): barcode/PLU, prices/weights, stock rollback, coupons, discounts/dual control, cash/split, duplicate sales/refunds, recovery tombstones, receipt numbering, refund limits, loyalty reversal, shift reconciliation and branch authorization",
  );
} finally {
  await database.close();
}
