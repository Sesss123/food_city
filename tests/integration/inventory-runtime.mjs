import { createRequire } from "node:module";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
const require = createRequire(
  new URL("../../apps/api/package.json", import.meta.url),
);
require("reflect-metadata");
export async function inventoryRuntime(native = false, beforeInventory) {
  for (const key of [
    "IDENTITY_CSRF_KEY",
    "IDENTITY_MFA_KEY",
    "IDENTITY_AUDIT_KEY",
  ])
    process.env[key] = randomBytes(32).toString("hex");
  process.env.NODE_ENV = "test";
  let database,
    mode = "embedded PostgreSQL";
  if (native) {
    const url = process.env.INVENTORY_TEST_DATABASE_URL;
    if (!url || !new URL(url).pathname.includes("inventory_test")) {
      console.error(
        "BLOCKED: configure disposable INVENTORY_TEST_DATABASE_URL; database name must include inventory_test",
      );
      process.exit(2);
    }
    const migrated = spawnSync("pnpm", ["db:migrate"], {
      shell: process.platform === "win32",
      env: { ...process.env, DATABASE_URL: url },
      stdio: "inherit",
    });
    if (migrated.status !== 0) process.exit(1);
    const { Pool } = require("pg"),
      pool = new Pool({
        connectionString: url,
        max: 8,
        connectionTimeoutMillis: 3000,
      });
    database = {
      query: (sql, values) => pool.query(sql, values),
      transaction: async (work) => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const value = await work({
            query: (sql, values) => client.query(sql, values),
          });
          await client.query("COMMIT");
          return value;
        } catch (e) {
          await client.query("ROLLBACK");
          throw e;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
    mode = "native PostgreSQL";
  } else {
    const entry = readdirSync("node_modules/.pnpm").find((n) =>
      n.startsWith("@electric-sql+pglite@0.4.3"),
    );
    if (!entry) throw Error("Pinned embedded SQL engine is unavailable");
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
      "202611020011_branch_catalog",
    ]) {
      if (folder === "202610300004_inventory" && beforeInventory)
        await beforeInventory(database);
      await database.exec(
        readFileSync(
          "database/migrations/" + folder + "/migration.sql",
          "utf8",
        ),
      );
    }
  }
  const adapt = (db) => ({
    query: async (sql, values = []) => (await db.query(sql, values)).rows,
  });
  const store = {
    ...adapt(database),
    transaction: (scope, work) =>
      database.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          scope,
        ]);
        return work(adapt(tx));
      }),
  };
  const { Audit } = await import("../../apps/api/dist/identity/audit.js"),
    { AuthService } =
      await import("../../apps/api/dist/identity/auth.service.js"),
    { Approvals } = await import("../../apps/api/dist/identity/approvals.js"),
    { seedIdentity } =
      await import("../../apps/api/dist/identity/bootstrap.js"),
    { roleBlueprints } =
      await import("../../apps/api/dist/identity/catalog.js");
  const { InventoryAccess } =
      await import("../../apps/api/dist/inventory/access.js"),
    { InventoryLedger } =
      await import("../../apps/api/dist/inventory/ledger.js"),
    { ReceivingService } =
      await import("../../apps/api/dist/inventory/receiving.js"),
    { TransferService } =
      await import("../../apps/api/dist/inventory/transfers.js"),
    { InventoryControls } =
      await import("../../apps/api/dist/inventory/controls.js"),
    { InventoryQueries } =
      await import("../../apps/api/dist/inventory/queries.js"),
    { ReplenishmentService } =
      await import("../../apps/api/dist/inventory/replenishment.js");
  const audit = new Audit(store),
    auth = new AuthService(store, null, audit, null, null),
    approvals = new Approvals(auth),
    access = new InventoryAccess(auth),
    ledger = new InventoryLedger(),
    receiving = new ReceivingService(access, ledger),
    transfers = new TransferService(access, ledger, receiving),
    controls = new InventoryControls(access, ledger, approvals),
    queries = new InventoryQueries(access),
    replenishment = new ReplenishmentService(access);
  const org = randomUUID(),
    branch = randomUUID(),
    destination = randomUUID(),
    suffix = randomBytes(5).toString("hex");
  await store.query(
    'INSERT INTO public."Organization"(id,code,name,"updatedAt") VALUES($1,$2,$2,now())',
    [org, "INV_" + suffix],
  );
  await seedIdentity(store, org);
  for (const [id, code] of [
    [branch, "WH_" + suffix],
    [destination, "BR_" + suffix],
  ]) {
    await store.query(
      'INSERT INTO public."Branch"(id,"organizationId",code,name,"updatedAt") VALUES($1,$2,$3,$3,now())',
      [id, org, code],
    );
    await ledger.ensureBranch(store, org, id);
  }
  const user = async (roleCode = "system-owner", branchId = null) => {
    const blueprint = roleBlueprints.find((r) => r.code === roleCode),
      p = {
        organizationId: org,
        userId: randomUUID(),
        sessionId: randomUUID(),
        deviceId: randomUUID(),
        branchId,
        terminalId: null,
        permissions: blueprint.permissions,
        globalPermissions: branchId ? [] : blueprint.permissions,
        mfaVerified: true,
        mfaRequired: true,
        stepUpAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        displayName: "Inventory SQL fixture",
      };
    await store.query(
      'INSERT INTO public."User"(id,"organizationId",email,"displayName","updatedAt") VALUES($1,$2,$3,$4,now())',
      [p.userId, org, p.userId + "@example.invalid", p.displayName],
    );
    const [role] = await store.query(
      'SELECT id FROM public."Role" WHERE "organizationId"=$1 AND code=$2',
      [org, roleCode],
    );
    await store.query(
      "INSERT INTO identity.user_role_assignments(id,organization_id,user_id,role_id,branch_id) VALUES($1,$2,$3,$4,$5)",
      [randomUUID(), org, p.userId, role.id, branchId],
    );
    await store.query(
      "INSERT INTO identity.trusted_devices(id,organization_id,owner_id,name,kind,token_hash) VALUES($1,$2,$3,'SQL fixture','browser',$4)",
      [p.deviceId, org, p.userId, randomBytes(32).toString("hex")],
    );
    await store.query(
      "INSERT INTO identity.user_sessions(id,organization_id,user_id,device_id,access_hash,refresh_hash,csrf_hash,expires_at,access_expires_at,mfa_verified,step_up_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '1 hour',now()+interval '10 minutes',true,now())",
      [
        p.sessionId,
        org,
        p.userId,
        p.deviceId,
        ...Array.from({ length: 3 }, () => randomBytes(32).toString("hex")),
      ],
    );
    await store.query(
      "UPDATE identity.user_sessions SET branch_id=$2 WHERE id=$1",
      [p.sessionId, p.branchId],
    );
    return p;
  };
  const owner = await user(),
    other = await user(),
    sourceStaff = await user("warehouse-staff", branch),
    destinationStaff = await user("warehouse-staff", destination);
  const product = async (unit = "each", code = randomUUID()) => {
    const id = randomUUID();
    await store.query(
      "INSERT INTO retail.products(id,organization_id,sku,name,unit) VALUES($1,$2,$3,$3,$4)",
      [id, org, "TEST_" + code, unit],
    );
    return id;
  };
  const receive = async (
    productId,
    quantity,
    {
      branchId = branch,
      lotCode = "TEST-LOT-" + randomUUID(),
      expiresOn = null,
      unitCost = "10",
      unit = "each",
      supplierReference = "TEST-GRN-" + randomUUID(),
    } = {},
  ) => {
    const created = await receiving.create(
      owner,
      {
        branchId,
        supplierReference,
        lines: [{ productId, quantity, unit, unitCost }],
        sourceEvent: randomUUID(),
      },
      randomUUID(),
    );
    await receiving.approve(other, created.id, randomUUID(), randomUUID());
    const doc = await receiving.get(owner, created.id),
      bin = await ledger.bin(store, org, branchId, "SALES");
    const body = {
      sourceEvent: randomUUID(),
      items: [
        {
          lineId: doc.lines[0].id,
          quantity: doc.lines[0].quantity,
          lotCode,
          expiresOn,
          binId: bin,
        },
      ],
    };
    const receipt = await receiving.receive(
      owner,
      created.id,
      body,
      randomUUID(),
    );
    return { created, receipt, doc, body };
  };
  return {
    database,
    store,
    mode,
    org,
    branch,
    destination,
    owner,
    other,
    sourceStaff,
    destinationStaff,
    user,
    product,
    receive,
    audit,
    auth,
    approvals,
    access,
    ledger,
    receiving,
    transfers,
    controls,
    queries,
    replenishment,
    close: () => database.close(),
  };
}
