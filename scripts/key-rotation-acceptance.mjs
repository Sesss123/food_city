import { createRequire } from "node:module";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createAuthClient } from "./lib/e2e-auth-client.mjs";
import { totp } from "./lib/e2e-totp.mjs";
import { cleanupServices, migrateDatabase, startApiProcess, startServices, stopOwnedProcess } from "./lib/native-test-lifecycle.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const { Client } = createRequire(resolve(root, "apps/api/package.json"))("pg");
const password = randomBytes(24).toString("hex"), redisPassword = randomBytes(24).toString("hex");
const mfaKey = randomBytes(32).toString("hex"), auditKey = randomBytes(32).toString("hex"), csrfKey = randomBytes(32).toString("hex");
const newMfaKey = randomBytes(32).toString("hex"), newAuditKey = randomBytes(32).toString("hex"), newCsrfKey = randomBytes(32).toString("hex");
const org = `p0-03a-keyrot-${randomBytes(5).toString("hex")}`, ownerPassword = `Rotate_${randomBytes(12).toString("hex")}`;
const dir = mkdtempSync(join(tmpdir(), "retail-key-rotation-")), fixtureFile = join(dir, "fixture.json"), envFile = join(dir, ".env");
const env = { NODE_ENV: "test", MFA_ENABLED: "true", POSTGRES_USER: "retail_test", POSTGRES_PASSWORD: password, POSTGRES_DB: "retail_test", POSTGRES_PORT: "0", REDIS_PASSWORD: redisPassword, REDIS_PORT: "0", PORT: String(34000 + process.pid % 1000), CORS_ORIGINS: "", IDENTITY_CSRF_KEY: csrfKey, IDENTITY_MFA_KEY: mfaKey, IDENTITY_AUDIT_KEY: auditKey, BOOTSTRAP_ORG_CODE: org, BOOTSTRAP_ORG_NAME: "Disposable Key Rotation", BOOTSTRAP_OWNER_EMAIL: "owner@key-rotation.test", BOOTSTRAP_OWNER_PASSWORD: ownerPassword };
writeFileSync(envFile, Object.entries(env).map(([k,v]) => `${k}=${v}`).join("\n"), { mode: 0o600 });
const compose = ["--env-file", envFile, "-f", "infrastructure/compose.yaml", "-p", `retail-key-rotation-${process.pid}-${randomBytes(3).toString("hex")}`];
const command = (name, args, extra = {}, capture = false) => spawnSync(name, args, { cwd: root, env: { ...process.env, ...env, ...extra }, encoding: capture ? "utf8" : undefined, stdio: capture ? "pipe" : "inherit", shell: process.platform === "win32" });
const assert = (condition, message) => { if (!condition) throw new Error(message); };
let api;
let db;
let fixture;
let assertions = 0;
let acceptanceSummary;
function check(condition, message) { assert(condition, message); assertions++; }
function startApi() { return startApiProcess(env, root); }
function stopApi() { if (api) stopOwnedProcess(api); api = undefined; }
function invokeMigration() {
  return command("pnpm", ["--filter", "@retail/api", "security:migrate-mfa-keyring"], { NATIVE_FIXTURE_FILE: fixtureFile }, true);
}
try {
  const services = startServices(compose, env, root);
  env.DATABASE_URL = `postgresql://retail_test:${password}@127.0.0.1:${services.postgres}/retail_test?schema=public`;
  env.REDIS_URL = `redis://:${redisPassword}@127.0.0.1:${services.redis}`;
  env.CORS_ORIGINS = `http://127.0.0.1:${env.PORT}`;
  writeFileSync(envFile, Object.entries(env).map(([k,v]) => `${k}=${v}`).join("\n"), { mode: 0o600 });
  migrateDatabase(env, root);
  command("node", ["scripts/load-env.mjs", "pnpm", "security:bootstrap"]);
  command("node", ["scripts/load-env.mjs", "pnpm", "--filter", "@retail/api", "exec", "tsx", "src/identity/native-provision.ts"], { NATIVE_FIXTURE_FILE: fixtureFile });
  fixture = JSON.parse(readFileSync(fixtureFile, "utf8"));
  db = new Client({ connectionString: env.DATABASE_URL });
  await db.connect();

  // Produce real legacy v1 ciphertext from the existing provisioning path, then
  // inject a deterministic row-update failure to prove batch/cursor atomicity.
  const target = fixture.requester.userId;
  await db.query(`CREATE FUNCTION identity.test_rotation_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.user_id='${target}'::uuid THEN RAISE EXCEPTION 'injected_rotation_failure'; END IF; RETURN NEW; END $$`);
  await db.query("CREATE TRIGGER test_rotation_fail BEFORE UPDATE OF encrypted_secret ON identity.mfa_credentials FOR EACH ROW EXECUTE FUNCTION identity.test_rotation_fail()");
  env.IDENTITY_MFA_ACTIVE_KEY_ID = "mfa-test-v2";
  env.IDENTITY_MFA_KEYRING = JSON.stringify({ legacy: mfaKey, "mfa-test-v2": newMfaKey });
  const interrupted = invokeMigration();
  check(interrupted.status !== 0, "injected pre-commit failure must fail migration command");
  const afterFailure = await db.query("SELECT count(*) FILTER (WHERE encrypted_secret LIKE 'v1.%')::int AS legacy, count(*)::int AS total FROM identity.mfa_credentials");
  check(afterFailure.rows[0].legacy === afterFailure.rows[0].total, "failed batch leaves all legacy ciphertext untouched");
  const noCursor = await db.query("SELECT count(*)::int AS count FROM identity.key_rotation_jobs WHERE family='mfa'");
  check(noCursor.rows[0].count === 0, "failed first batch does not persist a cursor");
  await db.query("DROP TRIGGER test_rotation_fail ON identity.mfa_credentials");
  await db.query("DROP FUNCTION identity.test_rotation_fail()");

  const rotated = invokeMigration();
  check(rotated.status === 0, "resumed MFA ciphertext migration succeeds");
  const migrated = await db.query("SELECT count(*) FILTER (WHERE encrypted_secret LIKE 'v2.mfa-test-v2.%')::int AS current, count(*)::int AS total FROM identity.mfa_credentials");
  check(migrated.rows[0].current === migrated.rows[0].total && migrated.rows[0].total > 0, "every MFA ciphertext is tagged with active key ID");
  const complete = await db.query("SELECT completed_at IS NOT NULL AS completed FROM identity.key_rotation_jobs WHERE family='mfa' AND active_key_id='mfa-test-v2'");
  check(complete.rows[0]?.completed === true, "rotation progress is durably marked complete");
  const idempotent = invokeMigration();
  check(idempotent.status === 0, "rerunning completed rotation is idempotent");

  // Keep a live session and old CSRF value across an API restart. It proves both
  // migrated MFA decryption and the retained signing-key overlap behavior.
  api = await startApi();
  const client = createAuthClient(`http://127.0.0.1:${env.PORT}`, `http://127.0.0.1:${env.PORT}`);
  await client.authenticate({ organization: org, email: fixture.requester.email, password: fixture.requester.password, secret: totp(fixture.requester.secret, Math.floor(Date.now()/30000)), deviceName: "key-rotation-acceptance" });
  await client.stepUp({ password: fixture.requester.password, code: totp(fixture.requester.secret, Math.floor(Date.now()/30000)+1) });
  check(true, "authenticated MFA challenge and step-up decrypt migrated seed");
  const oldCsrf = client.currentCsrfToken();
  stopApi();
  env.IDENTITY_CSRF_ACTIVE_KEY_ID = "csrf-test-v2";
  env.IDENTITY_CSRF_KEYRING = JSON.stringify({ legacy: csrfKey, "csrf-test-v2": newCsrfKey });
  env.IDENTITY_AUDIT_ACTIVE_KEY_ID = "audit-test-v2";
  env.IDENTITY_AUDIT_KEYRING = JSON.stringify({ legacy: auditKey, "audit-test-v2": newAuditKey });
  api = await startApi();
  await client.request("auth/refresh", { method: "POST" });
  check(client.currentCsrfToken() !== oldCsrf, "existing session accepts retained CSRF signature then rotates to active key");
  const transition = await client.request("security/audit/key-rotation", { method: "POST", body: JSON.stringify({ previousKeyId: "legacy", reason: "Disposable acceptance key rotation" }) });
  check(transition.sequence, "step-up-authorized audit key-transition event is appended");
  const transitionEvent = await db.query("SELECT action,key_id,metadata->>'previousKeyId' AS previous_key_id,metadata->>'keyId' AS active_key_id FROM identity.audit_records WHERE id=$1", [transition.id]);
  check(transitionEvent.rows[0]?.action === "security.audit.key.rotation" && transitionEvent.rows[0]?.key_id === "audit-test-v2" && transitionEvent.rows[0]?.previous_key_id === "legacy" && transitionEvent.rows[0]?.active_key_id === "audit-test-v2", "immutable transition event records exact prior and active key IDs");
  const audit = await client.request("security/audit/verify");
  check(audit.valid === true, "legacy and versioned audit records verify across transition");
  const keys = await db.query("SELECT key_id,count(*)::int AS count FROM identity.audit_records WHERE organization_id=(SELECT id FROM public.\"Organization\" WHERE code=$1) GROUP BY key_id ORDER BY key_id NULLS FIRST", [org]);
  check(keys.rows.some(row => row.key_id === null) && keys.rows.some(row => row.key_id === "audit-test-v2"), "database contains immutable legacy and active-key audit records");
  acceptanceSummary = { assertions, migrationFailureExitCode: interrupted.status, migrationResumeExitCode: rotated.status, idempotentRerunExitCode: idempotent.status, migratedCredentials: migrated.rows[0].total, auditVerification: audit.valid, csrfOverlap: true };
} catch (error) {
  process.stderr.write(`KEY_ROTATION_ACCEPTANCE_FAIL: ${error instanceof Error ? error.message : "unknown failure"}\n`);
  process.exitCode = 1;
} finally {
  stopApi();
  if (db) await db.end().catch(() => undefined);
  let cleanup = false;
  try { cleanupServices(compose, env, root); cleanup = true; } catch (error) { process.stderr.write(`Disposable key rotation cleanup failed: ${error instanceof Error ? error.message : "unknown"}\n`); process.exitCode = 1; }
  if (acceptanceSummary) process.stdout.write(JSON.stringify({ ...acceptanceSummary, disposableCleanup: cleanup ? "confirmed" : "failed" }) + "\n");
  rmSync(dir, { recursive: true, force: true });
}
