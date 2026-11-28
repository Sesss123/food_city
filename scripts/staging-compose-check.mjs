import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "retail-compose-config-"));
try {
  const keys = [
    "STAGING_DATABASE_URL_FILE", "STAGING_DATABASE_CA_FILE", "STAGING_REDIS_URL_FILE",
    "STAGING_IDENTITY_CSRF_KEY_FILE", "STAGING_IDENTITY_CSRF_KEYRING_FILE", "STAGING_IDENTITY_MFA_KEY_FILE", "STAGING_IDENTITY_MFA_KEYRING_FILE", "STAGING_IDENTITY_AUDIT_KEY_FILE", "STAGING_IDENTITY_AUDIT_KEYRING_FILE",
    "STAGING_OFFLINE_SIGNING_PRIVATE_KEY_FILE", "STAGING_OFFLINE_SIGNING_PUBLIC_KEY_FILE",
    "STAGING_BRANCH_SYNC_MTLS_KEY_FILE", "STAGING_BRANCH_SYNC_MTLS_CERT_FILE", "STAGING_BRANCH_SYNC_CLIENT_CA_FILE",
    "STAGING_TLS_CERTIFICATE_FILE", "STAGING_TLS_PRIVATE_KEY_FILE",
  ];
  const env = {
    STAGING_API_IMAGE: `example.invalid/retail/api@sha256:${"a".repeat(64)}`,
    STAGING_ADMIN_IMAGE: `example.invalid/retail/admin@sha256:${"b".repeat(64)}`,
    STAGING_POS_IMAGE: `example.invalid/retail/pos@sha256:${"c".repeat(64)}`,
    STAGING_WAREHOUSE_IMAGE: `example.invalid/retail/warehouse@sha256:${"d".repeat(64)}`,
    STAGING_INGRESS_IMAGE: `example.invalid/retail/ingress@sha256:${"e".repeat(64)}`,
    STAGING_OFFLINE_SIGNING_KEY_ID: "staging-placeholder-v1",
    STAGING_IDENTITY_CSRF_ACTIVE_KEY_ID: "csrf-placeholder-v1",
    STAGING_IDENTITY_MFA_ACTIVE_KEY_ID: "mfa-placeholder-v1",
    STAGING_IDENTITY_AUDIT_ACTIVE_KEY_ID: "audit-placeholder-v1",
    STAGING_ADMIN_HOST: "admin.staging.invalid", STAGING_POS_HOST: "pos.staging.invalid",
    STAGING_WAREHOUSE_HOST: "warehouse.staging.invalid", STAGING_BIND_ADDRESS: "127.0.0.1",
    STAGING_EDGE_SYNC_HOST: "sync.staging.invalid", STAGING_SYNC_BIND_ADDRESS: "10.20.30.40",
  };
  for (const key of keys) {
    const path = join(temp, key.toLowerCase());
    writeFileSync(path, "placeholder-only-not-a-credential\n", { mode: 0o600 });
    env[key] = path.replaceAll("\\", "/");
  }
  const envFile = join(temp, "compose.env");
  writeFileSync(envFile, Object.entries(env).map(([key, value]) => `${key}=${value}`).join("\n"));
  const composeFile = resolve(root, "infrastructure/staging.compose.yaml");
  const result = spawnSync("docker", ["compose", "--env-file", envFile, "-f", composeFile, "config", "--quiet"], { cwd: root, encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0) {
    process.stderr.write(`STAGING_COMPOSE_CONFIG_FAIL: ${result.error?.message ?? `docker compose exited ${result.status}`}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write("Staging Compose model valid (synthetic secret file paths only; no services started).\n");
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}

