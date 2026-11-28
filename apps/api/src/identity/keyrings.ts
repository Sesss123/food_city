import type { IdentityConfig } from "./config.js";
import type { VersionedKeyring } from "./crypto.js";

function build(activeKeyId: string, configured: Record<string, string> | undefined, legacy: string): VersionedKeyring {
  const keys: Record<string, string> = { ...(configured ?? {}), legacy: configured?.legacy ?? legacy };
  if (!keys[activeKeyId]) throw new Error("Active key ID is not configured");
  return { activeKeyId, keys, legacyKey: legacy };
}

export const mfaKeyring = (config: IdentityConfig): VersionedKeyring =>
  build(config.IDENTITY_MFA_ACTIVE_KEY_ID, config.IDENTITY_MFA_KEYRING, config.IDENTITY_MFA_KEY);
export const auditKeyring = (config: IdentityConfig): VersionedKeyring =>
  build(config.IDENTITY_AUDIT_ACTIVE_KEY_ID, config.IDENTITY_AUDIT_KEYRING, config.IDENTITY_AUDIT_KEY);
export const csrfKeyring = (config: IdentityConfig): VersionedKeyring =>
  build(config.IDENTITY_CSRF_ACTIVE_KEY_ID, config.IDENTITY_CSRF_KEYRING, config.IDENTITY_CSRF_KEY);
