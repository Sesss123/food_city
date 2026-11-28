import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { createAuthClient } from "./lib/e2e-auth-client.mjs";
import { totp } from "./lib/e2e-totp.mjs";
import { cleanupServices, migrateDatabase, runCommand, startApiProcess, startServices, stopOwnedProcess } from "./lib/native-test-lifecycle.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(join(root, "apps/api/package.json"));
const { Client } = require("pg");
const secret = () => randomBytes(32).toString("hex");
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freePort(excluded = new Set()) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const server = createServer();
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    if (!excluded.has(String(port))) return String(port);
  }
  throw new Error("Could not allocate distinct disposable service ports");
}
async function waitReady(url, attempts = 60) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { const response = await fetch(url, { signal: AbortSignal.timeout(1500) }); if (response.ok) return response; last = `HTTP ${response.status}`; }
    catch (error) { last = error instanceof Error ? error.name : "network error"; }
    await pause(500);
  }
  throw new Error(`Readiness timeout (${last})`);
}
async function waitUnavailable(url, expected, attempts = 30) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (response.status === 503) {
        const body = await response.json();
        const dependencies = body.dependencies ?? body.message?.dependencies;
        if (dependencies && Object.entries(expected).every(([key, value]) => dependencies[key] === value)) return dependencies;
        last = JSON.stringify(dependencies ?? body);
      }
    } catch (error) { last = error instanceof Error ? error.name : "network error"; }
    await pause(500);
  }
  throw new Error(`Dependency outage was not reported by readiness (${last})`);
}
function docker(compose, env, args, options = {}) {
  const { spawnSync } = require("node:child_process");
  const result = spawnSync("docker", ["compose", ...compose, ...args], { cwd: root, env: { ...process.env, ...env }, encoding: "utf8", ...options });
  if (result.status !== 0) throw new Error(`Owned compose command failed (${result.status ?? result.signal ?? "unknown"}): ${args.join(" ")} ${String(result.stderr ?? "").slice(-1200)}`);
  return result;
}
function safeLog(message, data) { console.log(message, JSON.stringify(data)); }

const runId = randomUUID().slice(0, 10);
const temp = mkdtempSync(join(tmpdir(), `retail-prod-readiness-${runId}-`));
const composeEnvPath = join(temp, "compose.env");
const fixturePath = join(temp, "fixtures.json");
const orgCode = `p0-03a-${randomBytes(5).toString("hex")}`;
const postgresPort = await freePort();
const redisPort = await freePort(new Set([postgresPort]));
const apiPort = await freePort(new Set([postgresPort, redisPort]));
const env = {
  NODE_ENV: "test", MFA_ENABLED: "true", POSTGRES_USER: "retail_test", POSTGRES_DB: "retail_test", POSTGRES_PASSWORD: secret(), POSTGRES_PORT: postgresPort,
  REDIS_PASSWORD: secret(), REDIS_PORT: redisPort, IDENTITY_CSRF_KEY: secret(), IDENTITY_MFA_KEY: secret(), IDENTITY_AUDIT_KEY: secret(),
  BOOTSTRAP_ORG_CODE: orgCode, BOOTSTRAP_ORG_NAME: "Disposable production-mode acceptance", BOOTSTRAP_OWNER_EMAIL: "owner@readiness.test",
  BOOTSTRAP_OWNER_PASSWORD: `Owner_${secret()}`, BOOTSTRAP_SECOND_OWNER_EMAIL: "second@readiness.test", BOOTSTRAP_SECOND_OWNER_PASSWORD: `Owner2_${secret()}`,
  NATIVE_ACCEPTANCE_MULTI_ORG: "1", PORT: apiPort,
};
writeFileSync(composeEnvPath, Object.entries(env).filter(([key]) => /^(POSTGRES|REDIS)_/.test(key)).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
const compose = ["--env-file", composeEnvPath, "-f", "infrastructure/compose.yaml", "-p", `retail-readiness-${runId}`];
let api;
let cleanupOk = false;
let db;
try {
  const ports = startServices(compose, env, root);
  assert.equal(ports.postgres, postgresPort); assert.equal(ports.redis, redisPort);
  env.DATABASE_URL = `postgresql://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${ports.postgres}/${env.POSTGRES_DB}?schema=public`;
  env.REDIS_URL = `redis://:${env.REDIS_PASSWORD}@127.0.0.1:${ports.redis}`;
  migrateDatabase(env, root);
  runCommand("pnpm", ["security:bootstrap"], env, root);
  runCommand("pnpm", ["--filter", "@retail/api", "exec", "tsx", "src/identity/native-provision.ts"], { ...env, NATIVE_FIXTURE_FILE: fixturePath }, root);
  const { readFileSync } = await import("node:fs");
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));

  // Exercise the actual production configuration and auth guards while every
  // dependency remains confined to this unique Compose project.
  const runtimeEnv = {
    ...env, NODE_ENV: "production", MFA_ENABLED: "true", PUBLIC_APP_URL: "https://app.example.test", CORS_ORIGINS: `https://app.example.test`,
    PORT: apiPort, ENABLE_PAYMENTS: "false", ENABLE_HARDWARE: "false",
  };
  api = await startApiProcess(runtimeEnv, root);
  const origin = "https://app.example.test";
  const apiBase = `http://127.0.0.1:${apiPort}`;
  const anonymous = await fetch(`${apiBase}/api/v1/security/branches`);
  assert.equal(anonymous.status, 401);
  const docs = await fetch(`${apiBase}/api/docs`);
  assert.equal(docs.status, 404, "Swagger must not be mounted in production mode");
  safeLog("PRODUCTION_MODE_GUARDS_PASS", { anonymousBranches: anonymous.status, docs: docs.status });

  const companyA = createAuthClient(apiBase, origin);
  const loginA = await companyA.authenticate({ organization: orgCode, email: fixture.requester.email, password: fixture.requester.password, secret: totp(fixture.requester.secret), deviceName: "readiness-company-a" });
  assert.equal(loginA.me.userId, fixture.requester.userId);
  const sessionFixture = new Client({ connectionString: env.DATABASE_URL }); await sessionFixture.connect();
  const expiredStepUp = await sessionFixture.query("UPDATE identity.user_sessions SET step_up_at=now()-interval '10 minutes' WHERE id=(SELECT id FROM identity.user_sessions WHERE user_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1) RETURNING id", [loginA.me.userId]);
  await sessionFixture.end();
  assert.equal(expiredStepUp.rowCount, 1, "test fixture must expire only this disposable user's step-up timestamp");
  const deniedBeforeStepUp = await fetch(`${apiBase}/api/v1/security/branches`, {
    method: "POST", headers: { origin, cookie: companyA.cookieHeader(), "content-type": "application/json", "x-csrf-token": companyA.currentCsrfToken() },
    body: JSON.stringify({ code: "NO-STEPUP", name: "Denied before step-up", timezone: "Asia/Colombo", active: true }),
  });
  assert.equal(deniedBeforeStepUp.status, 403);
  await deniedBeforeStepUp.json(); // The API intentionally returns a generic 403 body to clients.
  await companyA.stepUp({ password: fixture.requester.password, code: totp(fixture.requester.secret, Math.floor(Date.now() / 30000) + 1) });
  const csrfDenied = await fetch(`${apiBase}/api/v1/security/branches`, { method: "POST", headers: { origin, cookie: companyA.cookieHeader(), "content-type": "application/json", "x-csrf-token": "invalid" }, body: JSON.stringify({ code: "NO-CSRF", name: "Denied CSRF", timezone: "Asia/Colombo", active: true }) });
  assert.equal(csrfDenied.status, 403);
  const branch = await companyA.request("security/branches", { method: "POST", body: JSON.stringify({ code: "READY01", name: "Readiness Branch", timezone: "Asia/Colombo", active: true }) });
  assert.ok(branch.id);
  assert.equal((await companyA.request("security/branches")).some(item => item.id === branch.id), true);
  safeLog("PRODUCTION_MODE_AUTH_RBAC_MFA_CSRF_STEPUP_PASS", { login: 200, missingStepUp: deniedBeforeStepUp.status, invalidCsrf: csrfDenied.status, branchCreate: 201, mfa: "required and completed" });

  const companyB = fixture.companyB;
  assert.ok(companyB, "multi-organization disposable fixture was required");
  const clientB = createAuthClient(apiBase, origin);
  const loginB = await clientB.authenticate({ organization: companyB.organizationCode, email: companyB.email, password: companyB.password, secret: totp(companyB.secret), deviceName: "readiness-company-b" });
  await clientB.stepUp({ password: companyB.password, code: totp(companyB.secret, Math.floor(Date.now() / 30000) + 1) });
  const branchesB = await clientB.request("security/branches");
  assert.equal(branchBreach(branchesB, branch.id), false);
  safeLog("PRODUCTION_MODE_TENANT_ISOLATION_PASS", { companyBLogin: 200, companyBPrivateBranchVisible: false, companyBUser: Boolean(loginB.me.userId) });

  db = new Client({ connectionString: env.DATABASE_URL }); await db.connect();
  const apiPid = api.pid;
  const probeLoad = async () => {
    const started = performance.now();
    const latencies = []; const failures = []; let next = 0;
    const workers = Array.from({ length: 10 }, async () => {
      while (next < 100) {
        const index = next++; const requestStarted = performance.now();
        try {
          const response = await fetch(`${apiBase}/api/v1/health/ready`, { signal: AbortSignal.timeout(5000) });
          if (!response.ok) failures.push(`request ${index}: HTTP ${response.status}`);
          else latencies.push(performance.now() - requestStarted);
        } catch (error) { failures.push(`request ${index}: ${error instanceof Error ? error.name : "network error"}`); }
      }
    });
    await Promise.all(workers);
    latencies.sort((a, b) => a - b);
    assert.equal(failures.length, 0, `readiness load had failed requests: ${failures.slice(0, 3).join(",")}`);
    return { requests: latencies.length, concurrency: 10, elapsedMs: Math.round(performance.now() - started), p95Ms: Math.round(latencies[Math.floor(latencies.length * 0.95) - 1] ?? 0), maxMs: Math.round(latencies.at(-1) ?? 0), failedRequests: failures.length };
  };
  const beforeRedis = await probeLoad();
  docker(compose, env, ["stop", "redis"]);
  const redisDown = await waitUnavailable(`${apiBase}/api/v1/health/ready`, { postgres: true, redis: false });
  docker(compose, env, ["start", "redis"]);
  const redisUp = await waitReady(`${apiBase}/api/v1/health/ready`);
  assert.equal(redisUp.status, 200);
  const redisUpBody = await redisUp.json();
  assert.equal(redisUpBody.dependencies.redis, true);
  assert.equal(api.pid, apiPid, "API process restarted during Redis recovery");
  const redisMap = docker(compose, env, ["port", "redis", "6379"]).stdout.trim().match(/:(\d+)$/)?.[1];
  assert.equal(redisMap, ports.redis, "Redis host endpoint changed across restart");
  assert.equal((await companyA.request("security/branches")).some(item => item.id === branch.id), true, "authenticated API query did not recover after Redis returned");
  safeLog("REDIS_STABLE_ENDPOINT_RECOVERY_PASS", { during: redisDown, after: redisUpBody.dependencies, originalApiPid: apiPid, currentApiPid: api.pid, stablePort: redisMap, beforeRedis });

  await db.end(); db = undefined;
  docker(compose, env, ["stop", "postgres"]);
  const pgDown = await waitUnavailable(`${apiBase}/api/v1/health/ready`, { postgres: false, redis: true });
  docker(compose, env, ["start", "postgres"]);
  const pgUp = await waitReady(`${apiBase}/api/v1/health/ready`);
  assert.equal((await pgUp.json()).dependencies.postgres, true);
  assert.equal(api.pid, apiPid, "API process restarted during PostgreSQL recovery");
  assert.equal((await companyA.request("security/branches")).some(item => item.id === branch.id), true, "database query pool did not recover after PostgreSQL returned");
  db = new Client({ connectionString: env.DATABASE_URL }); await db.connect();
  safeLog("POSTGRES_STABLE_ENDPOINT_POOL_RECOVERY_PASS", { during: pgDown, after: { postgres: true, redis: true }, originalApiPid: apiPid, currentApiPid: api.pid, stablePort: ports.postgres });

  const afterRecovery = await probeLoad();
  safeLog("READINESS_CONTROLLED_LOAD_PASS", { ...afterRecovery, baselineBeforeOutage: beforeRedis });
  const counts = await db.query('SELECT (SELECT count(*)::int FROM public."Organization") AS organizations,(SELECT count(*)::int FROM public."Branch") AS branches,(SELECT count(*)::int FROM identity.audit_records) AS audit_records');
  assert.equal(counts.rows[0].organizations, 2);
  assert.equal(counts.rows[0].branches, 1);
  safeLog("PRODUCTION_READINESS_DB_EVIDENCE", counts.rows[0]);
  console.log("PRODUCTION_READINESS_DISPOSABLE_ACCEPTANCE_PASS");
} catch (error) {
  console.error("PRODUCTION_READINESS_DISPOSABLE_ACCEPTANCE_FAIL", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
} finally {
  stopOwnedProcess(api);
  if (db) await db.end().catch(() => undefined);
  try { cleanupServices(compose, env, root); cleanupOk = true; console.log("PRODUCTION_READINESS_DOCKER_CLEANUP_PASS"); }
  catch (error) { console.error("PRODUCTION_READINESS_DOCKER_CLEANUP_FAIL", error instanceof Error ? error.message : "cleanup error"); process.exitCode = 1; }
  rmSync(temp, { recursive: true, force: true });
  if (!cleanupOk) console.error("Owned disposable compose project cleanup needs manual review:", compose.at(-1));
}

function branchBreach(branches, privateBranchId) { return branches.some(item => item.id === privateBranchId); }
