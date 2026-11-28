import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServices, cleanupServices, runCommand } from "./lib/native-test-lifecycle.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "retail-security-acceptance-"));
const env = { NODE_ENV: "test", POSTGRES_USER: "retail_test", POSTGRES_DB: "retail_security_test", POSTGRES_PASSWORD: randomBytes(24).toString("hex"), REDIS_PASSWORD: randomBytes(24).toString("hex"), POSTGRES_PORT: "0", REDIS_PORT: "0" };
const envFile = join(work, ".env");
writeFileSync(envFile, Object.entries(env).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
const compose = ["--env-file", envFile, "-f", "infrastructure/compose.yaml", "-p", `retail-security-${randomUUID().slice(0, 8)}`];
try {
  const ports = startServices(compose, env, root);
  runCommand(process.execPath, ["tests/integration/security.mjs"], {
    ...env,
    MFA_ENABLED: "true",
    SECURITY_TEST_DATABASE_URL: `postgresql://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${ports.postgres}/${env.POSTGRES_DB}`,
    SECURITY_TEST_REDIS_URL: `redis://:${env.REDIS_PASSWORD}@127.0.0.1:${ports.redis}`,
  }, root);
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally {
  try { cleanupServices(compose, env, root); } catch (error) { console.error(error.message); process.exitCode = 1; }
  rmSync(work, { recursive: true, force: true });
}
