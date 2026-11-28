import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { cleanupServices, migrateDatabase, runCommand, startServices } from "./lib/native-test-lifecycle.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(join(root, "apps/api/package.json"));
const { Client } = require("pg");
const secret = () => randomBytes(32).toString("hex");
async function coreDataHash(client) {
  const evidence = {
    organizations: (await client.query('SELECT id,code,name,currency FROM public."Organization" ORDER BY id')).rows,
    branches: (await client.query('SELECT id,"organizationId",code,name,timezone,active FROM public."Branch" ORDER BY id')).rows,
    users: (await client.query('SELECT id,"organizationId",email,"displayName",active FROM public."User" ORDER BY id')).rows,
    roles: (await client.query('SELECT id,"organizationId",code FROM public."Role" ORDER BY id')).rows,
    rolePermissions: (await client.query('SELECT "roleId","permissionId" FROM public."RolePermission" ORDER BY "roleId","permissionId"')).rows,
    auditChain: (await client.query('SELECT id,scope,sequence::text,action,target_type,target_id,occurred_at::text,previous_hash,hash FROM identity.audit_records ORDER BY scope,sequence')).rows,
  };
  return createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
}
async function freePort(avoid = new Set()) {
  for (let i = 0; i < 20; i++) {
    const server = createServer(); await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const port = String(server.address().port); await new Promise(resolve => server.close(resolve));
    if (!avoid.has(port)) return port;
  }
  throw new Error("Could not allocate non-overlapping disposable ports");
}
const runId = randomUUID().slice(0, 10), temp = mkdtempSync(join(tmpdir(), `retail-backup-drill-${runId}-`));
const dbName = `retail_test_${runId.replaceAll("-", "")}`;
const pgPort = await freePort(), redisPort = await freePort(new Set([pgPort])), restorePort = await freePort(new Set([pgPort, redisPort]));
const restoreContainer = `retail-restore-${runId}`;
const env = { NODE_ENV: "test", MFA_ENABLED: "true", POSTGRES_USER: "retail_test", POSTGRES_PASSWORD: secret(), POSTGRES_DB: dbName, POSTGRES_PORT: pgPort, REDIS_PASSWORD: secret(), REDIS_PORT: redisPort, IDENTITY_CSRF_KEY: secret(), IDENTITY_MFA_KEY: secret(), IDENTITY_AUDIT_KEY: secret(), BOOTSTRAP_ORG_CODE: `p0-03a-${randomBytes(4).toString("hex")}`, BOOTSTRAP_ORG_NAME: "Disposable backup drill", BOOTSTRAP_OWNER_EMAIL: "backup-owner@drill.test", BOOTSTRAP_OWNER_PASSWORD: `Owner_${secret()}`, BOOTSTRAP_SECOND_OWNER_EMAIL: "backup-second@drill.test", BOOTSTRAP_SECOND_OWNER_PASSWORD: `Owner2_${secret()}` };
const envFile = join(temp, "compose.env");
writeFileSync(envFile, Object.entries(env).filter(([key]) => /^(POSTGRES|REDIS)_/.test(key)).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
const compose = ["--env-file", envFile, "-f", "infrastructure/compose.yaml", "-p", `retail-backup-${runId}`];
const docker = (args, options = {}) => {
  const { spawnSync } = require("node:child_process");
  const result = spawnSync("docker", ["compose", ...compose, ...args], { cwd: root, env: { ...process.env, ...env }, encoding: "utf8", ...options });
  if (result.status !== 0) throw new Error(`Owned backup-drill Docker command failed (${result.status ?? result.signal ?? "unknown"}): ${args.join(" ")} ${String(result.stderr ?? "").slice(-1000)}`);
  return result;
};
let source;
let restoreStartedContainer = false;
const rawDocker = (args, options = {}) => {
  const { spawnSync } = require("node:child_process");
  return spawnSync("docker", args, { cwd: root, encoding: "utf8", windowsHide: true, ...options });
};
const restoreEnvFile = join(temp, "restore.env");
writeFileSync(restoreEnvFile, `POSTGRES_USER=${env.POSTGRES_USER}\nPOSTGRES_PASSWORD=${env.POSTGRES_PASSWORD}\nPOSTGRES_DB=${dbName}_restore\n`, { mode: 0o600 });
function dockerOwned(args, options) {
  const result = rawDocker(args, options);
  if (result.error || result.status !== 0) throw new Error(`Owned restore-container operation failed (${result.status ?? result.signal ?? "unknown"}): ${args[0]}`);
  return result;
}
async function waitForRestorePostgres() {
  for (let i = 0; i < 90; i++) {
    const check = rawDocker(["exec", restoreContainer, "pg_isready", "-U", env.POSTGRES_USER, "-d", `${dbName}_restore`]);
    if (check.status === 0) return;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error("Independent restore PostgreSQL did not become ready within 90 seconds");
}
try {
  const ports = startServices(compose, env, root);
  env.DATABASE_URL = `postgresql://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${ports.postgres}/${dbName}?schema=public`;
  env.REDIS_URL = `redis://:${env.REDIS_PASSWORD}@127.0.0.1:${ports.redis}`;
  migrateDatabase(env, root);
  runCommand("pnpm", ["security:bootstrap"], env, root);
  source = new Client({ connectionString: env.DATABASE_URL }); await source.connect();
  const sourceCounts = await source.query(`SELECT
    (SELECT count(*)::int FROM public."Organization") AS organizations,
    (SELECT count(*)::int FROM public."User") AS users,
    (SELECT count(*)::int FROM public."Role") AS roles,
    (SELECT count(*)::int FROM identity.audit_records) AS identity_audits,
    (SELECT count(*)::int FROM information_schema.tables WHERE table_schema IN ('public','identity','retail','inventory','finance','commerce','procurement','branch_sync')) AS tables`);
  assert.deepEqual(sourceCounts.rows[0], { organizations: 1, users: 2, roles: 13, identity_audits: 2, tables: sourceCounts.rows[0].tables });
  const sourceCoreHash = await coreDataHash(source);
  const dumpStarted = performance.now();
  const dump = docker(["exec", "-T", "postgres", "pg_dump", "-U", env.POSTGRES_USER, "-d", dbName, "-Fc", "--no-owner", "--no-privileges"], { encoding: null, maxBuffer: 256 * 1024 * 1024 }).stdout;
  assert.ok(Buffer.isBuffer(dump) && dump.length > 100_000, "pg_dump must produce a non-empty custom-format archive");
  const dumpMs = Math.round(performance.now() - dumpStarted);
  const restoreStarted = performance.now();
  dockerOwned(["run", "-d", "--name", restoreContainer, "--label", `com.retailnex.acceptance.run=${runId}`, "--env-file", restoreEnvFile, "-p", `127.0.0.1:${restorePort}:5432`, "postgres:18-alpine"]);
  restoreStartedContainer = true;
  await waitForRestorePostgres();
  dockerOwned(["exec", "-i", restoreContainer, "pg_restore", "-U", env.POSTGRES_USER, "-d", `${dbName}_restore`, "--no-owner", "--no-privileges"], { input: dump, maxBuffer: 256 * 1024 * 1024 });
  const restoreMs = Math.round(performance.now() - restoreStarted);
  const restored = new Client({ connectionString: `postgresql://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${restorePort}/${dbName}_restore` });
  try {
    await restored.connect();
    const restoredCounts = await restored.query(`SELECT
      (SELECT count(*)::int FROM public."Organization") AS organizations,
      (SELECT count(*)::int FROM public."User") AS users,
      (SELECT count(*)::int FROM public."Role") AS roles,
      (SELECT count(*)::int FROM identity.audit_records) AS identity_audits,
      (SELECT count(*)::int FROM information_schema.tables WHERE table_schema IN ('public','identity','retail','inventory','finance','commerce','procurement','branch_sync')) AS tables`);
    assert.deepEqual(restoredCounts.rows[0], sourceCounts.rows[0], "restored schema/data counts differ from source backup");
    const restoredCoreHash = await coreDataHash(restored);
    assert.equal(restoredCoreHash, sourceCoreHash, "restored representative tenant/role/audit data hash differs from source");
    console.log("BACKUP_RESTORE_DISPOSABLE_DRILL_PASS", JSON.stringify({ archiveBytes: dump.length, source: sourceCounts.rows[0], restored: restoredCounts.rows[0], coreDataHashMatches: true, backupMs: dumpMs, restoreMs, restoreType: "independent disposable PostgreSQL container and network namespace", productionRpoRtoMeasured: false }));
  } finally { await restored.end(); }
} catch (error) {
  console.error("BACKUP_RESTORE_DISPOSABLE_DRILL_FAIL", error instanceof Error ? error.message : "unknown error"); process.exitCode = 1;
} finally {
  if (source) await source.end().catch(() => undefined);
  if (restoreStartedContainer) {
    try { dockerOwned(["rm", "-f", restoreContainer]); console.log("BACKUP_RESTORE_OWNED_CONTAINER_CLEANUP_PASS", restoreContainer); }
    catch (error) { console.error("BACKUP_RESTORE_OWNED_CONTAINER_CLEANUP_FAIL", error instanceof Error ? error.message : "cleanup error"); process.exitCode = 1; }
  }
  try { const { spawnSync } = require("node:child_process"); const result = spawnSync("docker", ["compose", ...compose, "down", "-v", "--remove-orphans"], { cwd: root, env: { ...process.env, ...env }, stdio: "inherit" }); if (result.status !== 0) throw new Error(`cleanup status ${result.status}`); console.log("BACKUP_RESTORE_DOCKER_CLEANUP_PASS"); }
  catch (error) { console.error("BACKUP_RESTORE_DOCKER_CLEANUP_FAIL", error instanceof Error ? error.message : "cleanup error"); process.exitCode = 1; }
  rmSync(temp, { recursive: true, force: true });
}
