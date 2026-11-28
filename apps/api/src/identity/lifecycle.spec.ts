import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { AuthService } from "./auth.service.js";
import { identityConfig } from "./config.js";
import { seal, totp, totpSecret } from "./crypto.js";
import type { Sql } from "./store.js";
import type { IdentityContext } from "./types.js";

const key = "a".repeat(64);
const principal: IdentityContext = {
  userId: randomUUID(),
  organizationId: randomUUID(),
  sessionId: randomUUID(),
  deviceId: randomUUID(),
  branchId: null,
  terminalId: null,
  permissions: [],
  globalPermissions: [],
  mfaVerified: true,
  mfaRequired: true,
  stepUpAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
  displayName: "Lifecycle test",
};
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  for (const name of [
    "IDENTITY_CSRF_KEY",
    "IDENTITY_MFA_KEY",
    "IDENTITY_AUDIT_KEY",
  ])
    vi.stubEnv(name, key);
  vi.stubEnv("MFA_ENROLLMENT_SECONDS", "600");
});
afterEach(() => vi.unstubAllEnvs());

function fixture(
  sessionChanges: Record<string, unknown> = {},
  factorChanges: Record<string, unknown> = {},
) {
  const secret = totpSecret();
  const session = {
    id: principal.sessionId,
    user_id: principal.userId,
    organization_id: principal.organizationId,
    device_id: principal.deviceId,
    branch_id: null,
    terminal_id: null,
    revoked_at: null,
    expires_at: new Date(Date.now() + 3600000),
    last_seen_at: new Date(),
    step_up_at: new Date(),
    mfa_verified: true,
    ...sessionChanges,
  };
  const query = vi.fn(
    async (sql: string): Promise<Record<string, unknown>[]> => {
      if (sql.includes("FROM identity.user_sessions")) return [session];
      if (sql.includes("FROM identity.trusted_devices"))
        return [{ id: principal.deviceId, kind: "browser", terminal_id: null }];
      if (sql.includes("FROM identity.mfa_credentials"))
        return [
          {
            encrypted_secret: seal(key, principal.userId, secret),
            enabled_at: null,
            created_at: new Date(),
            ...factorChanges,
          },
        ];
      if (sql.includes('FROM public."User"'))
        return [
          {
            id: principal.userId,
            active: true,
            password_hash: "changed-password-hash",
          },
        ];
      return [];
    },
  );
  const tx = { query } as unknown as Sql;
  const store = {
    query: vi
      .fn()
      .mockResolvedValue([{ password_hash: "original-password-hash" }]),
    transaction: async (_scope: string, work: (sql: Sql) => Promise<unknown>) =>
      work(tx),
  };
  const audit = { append: vi.fn() },
    throttle = { check: vi.fn() },
    passwords = { verify: vi.fn().mockResolvedValue(true) };
  const service = new AuthService(
    store as unknown as ConstructorParameters<typeof AuthService>[0],
    passwords as unknown as ConstructorParameters<typeof AuthService>[1],
    audit as unknown as ConstructorParameters<typeof AuthService>[2],
    throttle as unknown as ConstructorParameters<typeof AuthService>[3],
    null as unknown as ConstructorParameters<typeof AuthService>[4],
  );
  return { service, query, tx, secret, throttle, audit };
}

describe("transaction-level account security", () => {
  it.each([
    { revoked_at: new Date() },
    { expires_at: new Date(0) },
    { last_seen_at: new Date(0) },
    { device_id: randomUUID() },
    { branch_id: randomUUID() },
    { terminal_id: randomUUID() },
  ])(
    "rejects a session invalidated after request authorization: %j",
    async (changes) => {
      const f = fixture(changes);
      await expect(
        f.service.confirmMfa("123456", principal, randomUUID()),
      ).rejects.toThrow();
      expect(
        f.query.mock.calls.some(([sql]) => /^(UPDATE|INSERT|DELETE)/.test(sql)),
      ).toBe(false);
      expect(f.audit.append).not.toHaveBeenCalled();
    },
  );
  it("rejects enrollment when a password changed during password verification", async () => {
    const f = fixture();
    await expect(
      f.service.startMfa("verified-before-change", principal, randomUUID()),
    ).rejects.toThrow();
    expect(
      f.query.mock.calls.some(([sql]) =>
        sql.startsWith("INSERT INTO identity.mfa_credentials"),
      ),
    ).toBe(false);
  });
  it("rejects expired enrollment even with the correct current TOTP", async () => {
    const f = fixture({}, { created_at: new Date(Date.now() - 601000) });
    await expect(
      f.service.confirmMfa(
        totp(f.secret, Math.floor(Date.now() / 30000)),
        principal,
        randomUUID(),
      ),
    ).rejects.toThrow("MFA enrollment expired");
    expect(
      f.query.mock.calls.some(([sql]) =>
        sql.startsWith("UPDATE identity.mfa_credentials"),
      ),
    ).toBe(false);
    expect(f.throttle.check).toHaveBeenCalledWith(
      "mfa-confirm",
      principal.userId,
      5,
      300,
    );
  });
  it("enrolls a current valid factor and revokes other sessions", async () => {
    const f = fixture();
    const result = await f.service.confirmMfa(
      totp(f.secret, Math.floor(Date.now() / 30000)),
      principal,
      randomUUID(),
    );
    expect(result.recoveryCodes).toHaveLength(10);
    expect(
      f.query.mock.calls.some(([sql]) =>
        sql.includes("id<>$2 AND revoked_at IS NULL"),
      ),
    ).toBe(true);
    expect(f.audit.append).toHaveBeenCalledOnce();
  });
  it("does not regenerate recovery codes after persisted step-up expires", async () => {
    const f = fixture({ step_up_at: new Date(0) });
    await expect(
      f.service.regenerateRecovery(principal, randomUUID()),
    ).rejects.toThrow("Recent MFA step-up required");
    expect(
      f.query.mock.calls.some(([sql]) =>
        sql.startsWith("DELETE FROM identity.recovery_codes"),
      ),
    ).toBe(false);
  });
  it("bounds enrollment configuration", () => {
    expect(identityConfig().MFA_ENROLLMENT_SECONDS).toBe(600);
    vi.stubEnv("MFA_ENROLLMENT_SECONDS", "86400");
    expect(() => identityConfig()).toThrow();
  });
});
