import { environmentSchema } from "@retail/validation";
import { readFileSync } from "node:fs";

// Supports Docker/Kubernetes secret mounts without placing secret values in
// deployment manifests. Errors intentionally identify only the variable name.
export const secretFileEnvironment = {
  DATABASE_URL: "DATABASE_URL_FILE",
  REDIS_URL: "REDIS_URL_FILE",
  IDENTITY_CSRF_KEY: "IDENTITY_CSRF_KEY_FILE",
  IDENTITY_MFA_KEY: "IDENTITY_MFA_KEY_FILE",
  IDENTITY_MFA_KEYRING: "IDENTITY_MFA_KEYRING_FILE",
  IDENTITY_AUDIT_KEY: "IDENTITY_AUDIT_KEY_FILE",
  IDENTITY_AUDIT_KEYRING: "IDENTITY_AUDIT_KEYRING_FILE",
  IDENTITY_CSRF_KEYRING: "IDENTITY_CSRF_KEYRING_FILE",
  OFFLINE_SIGNING_PRIVATE_KEY: "OFFLINE_SIGNING_PRIVATE_KEY_FILE",
  OFFLINE_SIGNING_PUBLIC_KEY: "OFFLINE_SIGNING_PUBLIC_KEY_FILE",
  PAYMENT_WEBHOOK_SECRET: "PAYMENT_WEBHOOK_SECRET_FILE",
  BRANCH_SYNC_MTLS_KEY: "BRANCH_SYNC_MTLS_KEY_FILE",
  BRANCH_SYNC_MTLS_CERT: "BRANCH_SYNC_MTLS_CERT_FILE",
  BRANCH_SYNC_CLIENT_CA: "BRANCH_SYNC_CLIENT_CA_FILE",
  SMTP_PASSWORD: "SMTP_PASSWORD_FILE",
} as const;

export function resolveSecretFiles<T extends Record<string, string | undefined>>(
  source: T,
): T {
  for (const [target, fileVariable] of Object.entries(secretFileEnvironment)) {
    const filePath = source[fileVariable];
    const inlineValue = source[target];
    if (filePath && inlineValue !== undefined)
      throw new Error(`Conflicting secret configuration for ${target}`);
    if (!filePath) continue;
    try {
      const value = readFileSync(filePath, "utf8").replace(/[\r\n]+$/, "");
      if (!value) throw new Error("empty");
      const mutable = source as Record<string, string | undefined>;
      mutable[target] = value;
      delete mutable[fileVariable];
    } catch {
      throw new Error(`Unable to read configured secret file for ${target}`);
    }
  }
  return source;
}

export const readEnvironment = () => {
  const input = resolveSecretFiles({ ...process.env });
  if (input.REDIS_URL && input.REDIS_PASSWORD) {
    try {
      const redis = new URL(input.REDIS_URL);
      if (!redis.password) redis.password = input.REDIS_PASSWORD;
      input.REDIS_URL = redis.toString();
    } catch {
      // Preserve the original value so the strict schema reports the invalid URL.
    }
  }
  return environmentSchema.parse(input);
};
