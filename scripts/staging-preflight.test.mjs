import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { validateStagingEnvironment } from "./staging-preflight.mjs";

const openssl = process.env.OPENSSL_PATH ?? (process.platform === "win32" ? "C:/Program Files/Git/usr/bin/openssl.exe" : "openssl");
const directory = mkdtempSync(join(tmpdir(), "retail-staging-preflight-"));
const call = (args) => execFileSync(openssl, args, { cwd: directory, stdio: "ignore" });
try {
  call(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "30", "-subj", "/CN=Retail Staging Test CA"]);
  call(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "tls.key", "-out", "tls.csr", "-subj", "/CN=admin.staging.test"]);
  writeFileSync(join(directory, "hosts.ext"), "subjectAltName=DNS:admin.staging.test,DNS:pos.staging.test,DNS:warehouse.staging.test,DNS:sync.staging.test\n");
  call(["x509", "-req", "-in", "tls.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "tls.crt", "-days", "30", "-extfile", "hosts.ext"]);

  const signing = generateKeyPairSync("ed25519");
  const writeSecret = (name, value) => {
    const path = join(directory, name);
    writeFileSync(path, value, { mode: 0o600 });
    return path;
  };
  const env = {
    NODE_ENV: "production", MFA_ENABLED: "true", ENABLE_PAYMENTS: "false", ENABLE_HARDWARE: "false",
    STAGING_ADMIN_HOST: "admin.staging.test", STAGING_POS_HOST: "pos.staging.test", STAGING_WAREHOUSE_HOST: "warehouse.staging.test",
    STAGING_EDGE_SYNC_HOST: "sync.staging.test", STAGING_SYNC_BIND_ADDRESS: "10.20.30.40",
    PUBLIC_APP_URL: "https://admin.staging.test",
    CORS_ORIGINS: "https://admin.staging.test,https://pos.staging.test,https://warehouse.staging.test",
    STAGING_API_IMAGE: `registry.example/retail/api@sha256:${"a".repeat(64)}`,
    STAGING_ADMIN_IMAGE: `registry.example/retail/admin@sha256:${"b".repeat(64)}`,
    STAGING_POS_IMAGE: `registry.example/retail/pos@sha256:${"c".repeat(64)}`,
    STAGING_WAREHOUSE_IMAGE: `registry.example/retail/warehouse@sha256:${"d".repeat(64)}`,
    STAGING_INGRESS_IMAGE: `registry.example/retail/ingress@sha256:${"e".repeat(64)}`,
    STAGING_OFFLINE_SIGNING_KEY_ID: "staging-2026-11",
    STAGING_IDENTITY_CSRF_ACTIVE_KEY_ID: "csrf-2026-11",
    STAGING_IDENTITY_MFA_ACTIVE_KEY_ID: "mfa-2026-11",
    STAGING_IDENTITY_AUDIT_ACTIVE_KEY_ID: "audit-2026-11",
    STAGING_BIND_ADDRESS: "10.20.30.41",
    STAGING_DATABASE_URL_FILE: writeSecret("database-url", "postgresql://staging_user:placeholder@postgres.staging.internal/retail?sslmode=verify-full&sslrootcert=%2Frun%2Fsecrets%2Fdatabase_ca_certificate"),
    STAGING_REDIS_URL_FILE: writeSecret("redis-url", "rediss://staging_user:placeholder@redis.staging.internal:6380/0"),
    STAGING_IDENTITY_CSRF_KEY_FILE: writeSecret("csrf-key", "a".repeat(64)),
    STAGING_IDENTITY_CSRF_KEYRING_FILE: writeSecret("csrf-ring", JSON.stringify({ "csrf-2026-11": "d".repeat(64) })),
    STAGING_IDENTITY_MFA_KEY_FILE: writeSecret("mfa-key", "b".repeat(64)),
    STAGING_IDENTITY_MFA_KEYRING_FILE: writeSecret("mfa-ring", JSON.stringify({ "mfa-2026-11": "e".repeat(64) })),
    STAGING_IDENTITY_AUDIT_KEY_FILE: writeSecret("audit-key", "c".repeat(64)),
    STAGING_IDENTITY_AUDIT_KEYRING_FILE: writeSecret("audit-ring", JSON.stringify({ "audit-2026-11": "f".repeat(64) })),
    STAGING_OFFLINE_SIGNING_PRIVATE_KEY_FILE: writeSecret("signing-private", signing.privateKey.export({ format: "pem", type: "pkcs8" }).toString()),
    STAGING_OFFLINE_SIGNING_PUBLIC_KEY_FILE: writeSecret("signing-public", signing.publicKey.export({ format: "pem", type: "spki" }).toString()),
    STAGING_TLS_CERTIFICATE_FILE: join(directory, "tls.crt"), STAGING_TLS_PRIVATE_KEY_FILE: join(directory, "tls.key"),
    STAGING_BRANCH_SYNC_MTLS_CERT_FILE: join(directory, "tls.crt"), STAGING_BRANCH_SYNC_MTLS_KEY_FILE: join(directory, "tls.key"),
    STAGING_BRANCH_SYNC_CLIENT_CA_FILE: join(directory, "ca.pem"), STAGING_DATABASE_CA_FILE: join(directory, "ca.pem"),
  };
  assert.deepEqual(validateStagingEnvironment(env), { status: "ready-for-staging-deployment-review" });
  assert.throws(() => validateStagingEnvironment({ ...env, MFA_ENABLED: "false" }), /MFA_ENABLED must be true/);
  assert.throws(() => validateStagingEnvironment({ ...env, STAGING_IDENTITY_MFA_KEYRING_FILE: writeSecret("bad-mfa-ring", "not-json") }), /must be a JSON key map/);
  assert.throws(() => validateStagingEnvironment({ ...env, STAGING_IDENTITY_AUDIT_ACTIVE_KEY_ID: "missing" }), /must contain the configured active key/);
  assert.throws(() => validateStagingEnvironment({ ...env, STAGING_SYNC_BIND_ADDRESS: "8.8.8.8" }), /private staging-interface IP/);
  assert.throws(() => validateStagingEnvironment({ ...env, REDIS_URL: "rediss://inline-secret@redis.staging.internal" }), /must be supplied through mounted file/);
  assert.throws(() => validateStagingEnvironment({ ...env, STAGING_REDIS_URL_FILE: writeSecret("bad-redis-url", "redis://staging_user:placeholder@redis.staging.internal:6380/0") }), /REDIS_URL must use authenticated TLS/);
  assert.throws(() => validateStagingEnvironment({ ...env, STAGING_API_IMAGE: "latest" }), /immutable OCI digest/);
  assert.throws(() => validateStagingEnvironment({ ...env, CORS_ORIGINS: "https://admin.staging.test" }), /CORS_ORIGINS must exactly match/);
  const mismatched = generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" }).toString();
  assert.throws(() => validateStagingEnvironment({ ...env, STAGING_OFFLINE_SIGNING_PUBLIC_KEY_FILE: writeSecret("bad-signing-public", mismatched) }), /Offline signing key does not match/);
  assert.throws(() => validateStagingEnvironment({ ...env, STAGING_DATABASE_URL_FILE: writeSecret("bad-database-url", "postgresql://staging_user:placeholder@postgres.staging.internal/retail?sslmode=require&sslrootcert=%2Frun%2Fsecrets%2Fdatabase_ca_certificate") }), /sslmode=verify-full/);
  process.stdout.write("Staging deployment preflight: 11 assertions passed; generated credentials/certificates stayed in a cleaned temporary directory.\n");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
