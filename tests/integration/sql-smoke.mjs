// SQL/constraint smoke check using the embedded PostgreSQL engine bundled with pinned Prisma 7.
// This does not replace integration against the configured PostgreSQL and Redis services.
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { randomUUID, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
const { readdirSync } = await import("node:fs");
const { resolve } = await import("node:path");
const entry = readdirSync("node_modules/.pnpm").find((name) =>
  name.startsWith("@electric-sql+pglite@0.4.3"),
);
if (!entry) {
  console.error(
    "BLOCKED: embedded PostgreSQL dev dependency is unavailable. Run the real service integration suite instead.",
  );
  process.exit(2);
}
const { PGlite } = await import(
  pathToFileURL(
    resolve(
      "node_modules/.pnpm",
      entry,
      "node_modules/@electric-sql/pglite/dist/index.js",
    ),
  ).href
);
const database = new PGlite();
for (const name of [
  "IDENTITY_CSRF_KEY",
  "IDENTITY_MFA_KEY",
  "IDENTITY_AUDIT_KEY",
])
  process.env[name] = randomBytes(32).toString("hex");
process.env.NODE_ENV = "test";
try {
  await database.exec(
    readFileSync(
      "database/migrations/202610290001_foundation/migration.sql",
      "utf8",
    ),
  );
  await database.exec(
    readFileSync(
      "database/migrations/202610290002_identity/migration.sql",
      "utf8",
    ),
  );
  const org = randomUUID(),
    otherOrg = randomUUID(),
    user = randomUUID(),
    foreignRole = randomUUID();
  for (const [id, code] of [
    [org, "SQL_A"],
    [otherOrg, "SQL_B"],
  ])
    await database.query(
      'INSERT INTO public."Organization"(id,code,name,"updatedAt") VALUES($1,$2,$2,now())',
      [id, code],
    );
  await database.query(
    'INSERT INTO public."User"(id,"organizationId",email,"displayName","updatedAt") VALUES($1,$2,$3,$4,now())',
    [user, org, "sql-test@example.invalid", "SQL test"],
  );
  await database.query(
    'INSERT INTO public."Role"(id,"organizationId",code) VALUES($1,$2,$3)',
    [foreignRole, otherOrg, "foreign-role"],
  );
  await assert.rejects(
    database.query(
      "INSERT INTO identity.user_role_assignments(id,organization_id,user_id,role_id) VALUES($1,$2,$3,$4)",
      [randomUUID(), org, user, foreignRole],
    ),
    (error) => error.code === "23503",
  );
  const { Audit } = await import("../../apps/api/dist/identity/audit.js");
  const adapt = (sql) => ({
    query: async (text, values = []) => (await sql.query(text, values)).rows,
  });
  const store = {
    ...adapt(database),
    transaction: (_scope, work) =>
      database.transaction((tx) => work(adapt(tx))),
  };
  const audit = new Audit(store);
  const { AuthService } =
    await import("../../apps/api/dist/identity/auth.service.js");
  const auth = new AuthService(store, null, audit, null, null);
  const branch = randomUUID(),
    otherBranch = randomUUID(),
    terminal = randomUUID(),
    pendingDevice = randomUUID();
  for (const [id, code] of [
    [branch, "PAIR_A"],
    [otherBranch, "PAIR_B"],
  ])
    await database.query(
      'INSERT INTO public."Branch"(id,"organizationId",code,name,"updatedAt") VALUES($1,$2,$3,$3,now())',
      [id, org, code],
    );
  await database.query(
    'INSERT INTO public."Terminal"(id,"organizationId","branchId",code,"updatedAt") VALUES($1,$2,$3,$4,now())',
    [terminal, org, branch, "PAIR"],
  );
  await database.query(
    "INSERT INTO identity.trusted_devices(id,organization_id,owner_id,branch_id,terminal_id,name,kind,token_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
    [
      pendingDevice,
      org,
      user,
      branch,
      terminal,
      "SQL terminal",
      "terminal",
      "a".repeat(64),
    ],
  );
  assert.equal(
    await auth.activeDevice(adapt(database), pendingDevice, org, branch),
    undefined,
    "unpaired transfer credential cannot authenticate a terminal",
  );
  assert.ok(
    await auth.activeDevice(adapt(database), pendingDevice, org, branch, true),
    "pairing can validate a pending device",
  );
  await database.query(
    "UPDATE identity.trusted_devices SET paired_at=now() WHERE id=$1",
    [pendingDevice],
  );
  assert.equal(
    (await auth.activeDevice(adapt(database), pendingDevice, org, branch)).id,
    pendingDevice,
  );
  assert.equal(
    await auth.activeDevice(adapt(database), pendingDevice, org, otherBranch),
    undefined,
    "cross-branch terminal use denied",
  );
  await database.query(
    "UPDATE identity.trusted_devices SET revoked_at=now() WHERE id=$1",
    [pendingDevice],
  );
  assert.equal(
    await auth.activeDevice(adapt(database), pendingDevice, org, branch),
    undefined,
    "revoked device denied",
  );

  const browserDevice = randomUUID(),
    sessionId = randomUUID();
  await database.query(
    "INSERT INTO identity.trusted_devices(id,organization_id,owner_id,name,kind,token_hash) VALUES($1,$2,$3,$4,$5,$6)",
    [browserDevice, org, user, "Lifecycle browser", "browser", "b".repeat(64)],
  );
  await database.query(
    "INSERT INTO identity.user_sessions(id,organization_id,user_id,device_id,access_hash,refresh_hash,csrf_hash,expires_at,access_expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '1 hour',now()+interval '5 minutes')",
    [
      sessionId,
      org,
      user,
      browserDevice,
      "c".repeat(64),
      "d".repeat(64),
      "e".repeat(64),
    ],
  );
  const context = {
    sessionId,
    userId: user,
    organizationId: org,
    deviceId: browserDevice,
    branchId: null,
    terminalId: null,
  };
  await database.transaction(async (tx) =>
    assert.equal(
      (await auth.assertLiveSession(adapt(tx), context)).id,
      sessionId,
    ),
  );
  await database.query(
    "UPDATE identity.user_sessions SET revoked_at=now() WHERE id=$1",
    [sessionId],
  );
  await assert.rejects(
    database.transaction((tx) => auth.assertLiveSession(adapt(tx), context)),
    "transaction-level check rejects a revoked session",
  );

  await database.transaction((tx) =>
    audit.append(
      adapt(tx),
      {
        organizationId: org,
        actorId: user,
        branchId: null,
        terminalId: null,
        requestId: randomUUID(),
      },
      "security.sql_smoke",
      "user",
      user,
      { reason: "test", password: "must_be_removed" },
    ),
  );
  await database.transaction((tx) =>
    audit.append(
      adapt(tx),
      {
        organizationId: org,
        actorId: user,
        branchId: null,
        terminalId: null,
        requestId: randomUUID(),
      },
      "security.sql_smoke.second",
      "user",
      user,
    ),
  );
  assert.equal((await audit.verify(org)).valid, true);
  await assert.rejects(
    database.query(
      "UPDATE identity.audit_records SET target_id=$1 WHERE organization_id=$2",
      ["altered", org],
    ),
    (error) => error.code === "P0001",
  );
  const result = await database.query(
    "SELECT metadata FROM identity.audit_records WHERE organization_id=$1 ORDER BY sequence",
    [org],
  );
  assert.ok(!JSON.stringify(result.rows).includes("must_be_removed"));
  console.log(
    "PASS: both migrations, tenant FK enforcement, persisted audit integrity chain, metadata sanitization and database append-only trigger (embedded PostgreSQL)",
  );
} finally {
  await database.close();
}
