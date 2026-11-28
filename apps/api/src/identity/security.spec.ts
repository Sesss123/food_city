import "reflect-metadata";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { Reflector } from "@nestjs/core";
import type { ExecutionContext } from "@nestjs/common";
import type { Response } from "express";
import {
  base32,
  totp,
  acceptedCounter,
  seal,
  unseal,
  canonical,
  signedCsrf,
  validCsrf,
  digest,
  opaque,
  money,
  unsealWithKeyring,
  reencryptWithKeyring,
  validCsrfWithKeyring,
} from "./crypto.js";
import { chainHash, chainHashVersioned, sanitizeMetadata } from "./audit.js";
import {
  effectiveGrants,
  canAccessBranch,
  type IdentityContext,
  type IdentityRequest,
} from "./types.js";
import { AuthorizationGuard } from "./guard.js";
import { cookieName, csrf, type Throttle } from "./http-security.js";
import type { AuthService } from "./auth.service.js";
import { Passwords } from "./passwords.js";
import { identityConfig } from "./config.js";
import { Approvals, approvalDigest } from "./approvals.js";
import type { Sql } from "./store.js";
import {
  approvalRequestSchema,
  loginSchema,
  roleSchema,
  stepUpSchema,
} from "@retail/validation";
const key = "a".repeat(64),
  org = randomUUID(),
  branch = randomUUID(),
  otherBranch = randomUUID();
const actor: IdentityContext = {
  userId: randomUUID(),
  organizationId: org,
  sessionId: randomUUID(),
  deviceId: randomUUID(),
  branchId: branch,
  terminalId: null,
  permissions: ["staff.read"],
  globalPermissions: [],
  mfaRequired: false,
  mfaVerified: false,
  stepUpAt: null,
  expiresAt: new Date(Date.now() + 3600000).toISOString(),
  displayName: "Test",
};
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  for (const name of [
    "IDENTITY_CSRF_KEY",
    "IDENTITY_MFA_KEY",
    "IDENTITY_AUDIT_KEY",
  ])
    vi.stubEnv(name, key);
  vi.stubEnv("DATABASE_URL", "postgresql://localhost/test");
  vi.stubEnv("REDIS_URL", "redis://localhost:6379");
  vi.stubEnv("CORS_ORIGINS", "http://localhost:5173");
});
afterEach(() => vi.unstubAllEnvs());
describe("credential cryptography", () => {
  it("matches RFC 6238 SHA-1 test vectors and prevents accepted-step replay", () => {
    const secret = base32(Buffer.from("12345678901234567890"));
    expect(totp(secret, 1, 8)).toBe("94287082");
    expect(acceptedCounter(secret, "287082", -1, 59000)).toBe(1);
    expect(acceptedCounter(secret, "287082", 1, 59000)).toBeNull();
    expect(totp(secret, Math.floor(20000000000 / 30), 8)).toBe("65353130");
  });
  it("authenticates encrypted seeds and binds ciphertext to its account", () => {
    const encrypted = seal(key, "user-A", "secret");
    expect(unseal(key, "user-A", encrypted)).toBe("secret");
    expect(() => unseal(key, "user-B", encrypted)).toThrow();
    expect(() => unseal("b".repeat(64), "user-A", encrypted)).toThrow();
    const parts = encrypted.split(".");
    parts[3] = Buffer.from(randomBytes(20)).toString("base64url");
    expect(() => unseal(key, "user-A", parts.join("."))).toThrow();
  });
  it("rotates legacy MFA ciphertext with authenticated versioned keys", () => {
    const old = seal(key, "user-rotate", "seed-value");
    const ring = { activeKeyId: "mfa-2026-11", legacyKey: key, keys: { legacy: key, "mfa-2026-11": "b".repeat(64) } };
    const migrated = reencryptWithKeyring(ring, "user-rotate", old);
    expect(migrated).toMatch(/^v2\.mfa-2026-11\./);
    expect(unsealWithKeyring(ring, "user-rotate", migrated)).toBe("seed-value");
    expect(reencryptWithKeyring(ring, "user-rotate", migrated)).toBe(migrated);
    expect(() => unsealWithKeyring({ ...ring, keys: { legacy: key } }, "user-rotate", migrated)).toThrow("unknown key ID");
    const parts = migrated.split(".");
    parts[3] = (parts[3]?.startsWith("A") ? "B" : "A") + (parts[3]?.slice(1) ?? "");
    const tampered = parts.join(".");
    expect(() => unsealWithKeyring(ring, "user-rotate", tampered)).toThrow();
    expect(() => unsealWithKeyring(ring, "another-user", migrated)).toThrow();
  });
  it("accepts CSRF signatures during retained-key overlap and rejects them after retirement", () => {
    const oldCsrf = signedCsrf(key, 300);
    const overlap = { activeKeyId: "csrf-new", legacyKey: key, keys: { legacy: key, "csrf-new": "b".repeat(64) } };
    expect(validCsrfWithKeyring(overlap, oldCsrf)).toBe(true);
    expect(validCsrfWithKeyring({ activeKeyId: "csrf-new", legacyKey: "b".repeat(64), keys: { "csrf-new": "b".repeat(64) } }, oldCsrf)).toBe(false);
  });
  it("fails closed when an active MFA or audit key ID is absent and accepts a configured keyring", () => {
    vi.stubEnv("IDENTITY_MFA_ACTIVE_KEY_ID", "mfa-2");
    expect(() => identityConfig()).toThrow();
    vi.stubEnv("IDENTITY_MFA_KEYRING", JSON.stringify({ "mfa-2": "b".repeat(64) }));
    vi.stubEnv("IDENTITY_AUDIT_ACTIVE_KEY_ID", "audit-2");
    expect(() => identityConfig()).toThrow();
    vi.stubEnv("IDENTITY_AUDIT_KEYRING", JSON.stringify({ "audit-2": "c".repeat(64) }));
    expect(identityConfig().IDENTITY_MFA_ACTIVE_KEY_ID).toBe("mfa-2");
  });
  it("uses independent random 256-bit opaque identifiers", () => {
    const tokens = Array.from({ length: 100 }, opaque);
    expect(new Set(tokens).size).toBe(100);
    expect(tokens.every((v) => /^[A-Za-z0-9_-]{43}$/.test(v))).toBe(true);
  });
  it("enforces Argon2id security floors and verifies passwords", async () => {
    vi.stubEnv("ARGON_MEMORY_KIB", "19456");
    vi.stubEnv("ARGON_ITERATIONS", "2");
    const passwords = new Passwords();
    const hash = await passwords.hash("a deliberately long test password");
    expect(hash).toMatch(/^\$argon2id\$v=19\$/);
    expect(
      Object.fromEntries(
        (hash.split("$")[3] ?? "").split(",").map((part) => part.split("=")),
      ),
    ).toEqual({ m: "19456", t: "2", p: "1" });
    expect(
      await passwords.verify(hash, "a deliberately long test password"),
    ).toBe(true);
    expect(await passwords.verify(hash, "incorrect")).toBe(false);
    vi.stubEnv("ARGON_MEMORY_KIB", "8192");
    expect(() => identityConfig()).toThrow();
  });
  it("compares four-decimal monetary thresholds without float rounding", () => {
    expect(money("90071992547409.9999")).toBe(900719925474099999n);
    expect(money("0.1")).toBe(1000n);
    for (const invalid of ["-1", "1e3", "0.00001", "01", "Infinity"])
      expect(() => money(invalid)).toThrow();
  });
});
describe("scope and input boundaries", () => {
  it("normalizes organization codes before exact authentication lookup", () => {
    const parsed = loginSchema.parse({
      organization: "  retail-demo ",
      email: "DEMO@example.com",
      password: "demo-password",
    });
    expect(parsed.organization).toBe("RETAIL-DEMO");
    expect(parsed.email).toBe("demo@example.com");
  });

  it("never turns branch grants into organization-wide authority", () => {
    const grants = [
      { permission: "staff.read", branchId: branch },
      { permission: "finance.read", branchId: otherBranch },
      { permission: "catalog.read", branchId: null },
    ];
    expect(effectiveGrants(grants, null)).toEqual(["catalog.read"]);
    expect(effectiveGrants(grants, branch)).toEqual([
      "staff.read",
      "catalog.read",
    ]);
    expect(canAccessBranch(actor, "staff.read", otherBranch)).toBe(false);
    expect(canAccessBranch(actor, "staff.read", null)).toBe(false);
  });
  it("rejects role/organization injection and invalid authentication payloads", () => {
    expect(
      loginSchema.safeParse({
        organization: "x",
        email: "a@example.com",
        password: "x",
        permissions: ["*"],
      }).success,
    ).toBe(false);
    expect(
      roleSchema.safeParse({
        code: "owner",
        name: "x",
        permissions: ["*"],
        organizationId: org,
      }).success,
    ).toBe(false);
    expect(
      approvalRequestSchema.safeParse({
        action: "fake.success",
        targetId: randomUUID(),
      }).success,
    ).toBe(false);
  });
});
describe("CSRF, fixation and protected-route defaults", () => {
  function request(
    method = "POST",
    headers: Record<string, string> = {},
  ): IdentityRequest {
    return {
      method,
      path: "/api/v1/security/users",
      ip: "127.0.0.1",
      headers,
      header: (name: string) => headers[name.toLowerCase()],
    } as unknown as IdentityRequest;
  }
  function context(
    req: IdentityRequest,
    metadata: Record<string, unknown> = {},
  ) {
    const handler = () => undefined;
    for (const [name, value] of Object.entries(metadata))
      Reflect.defineMetadata(name, value, handler);
    const response = { setHeader: vi.fn() } as unknown as Response;
    return {
      getType: () => "http",
      getHandler: () => handler,
      getClass: () => class Test {},
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => response,
      }),
    } as unknown as ExecutionContext;
  }
  function guard(principal = actor) {
    const auth = {
      resolve: vi.fn().mockResolvedValue(principal),
      store: {
        query: vi.fn().mockResolvedValue([{ csrf_hash: digest(signed) }]),
      },
    } as unknown as AuthService;
    return {
      auth,
      guard: new AuthorizationGuard(new Reflector(), auth, {
        check: vi.fn(),
      } as unknown as Throttle),
    };
  }
  const signed = signedCsrf(key, 300);
  const headers = () => ({
    origin: "http://localhost:5173",
    cookie: "retail_csrf=" + signed,
    "x-csrf-token": signed,
  });
  it("rejects CSRF even on public login and rejects a foreign origin", async () => {
    const g = guard();
    await expect(
      g.guard.canActivate(context(request(), { public: true })),
    ).rejects.toThrow();
    await expect(
      g.guard.canActivate(
        context(
          request("POST", { ...headers(), origin: "https://attacker.example" }),
          { public: true },
        ),
      ),
    ).rejects.toThrow();
    expect(g.auth.resolve).not.toHaveBeenCalled();
  });
  it("rejects forged, expired and duplicate-name CSRF cookies", () => {
    expect(validCsrf(key, signedCsrf(key, 1, 1000), 5000)).toBe(false);
    expect(validCsrf(key, signed + "x")).toBe(false);
    expect(() =>
      csrf(
        request("POST", {
          ...headers(),
          cookie: "retail_csrf=" + signed + "; retail_csrf=" + signed,
        }),
      ),
    ).toThrow();
  });
  it("uses __Host-prefixed production cookie names", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PUBLIC_APP_URL", "https://retail.example");
    expect(cookieName("session")).toBe("__Host-retail_session");
  });
  it("denies routes with no explicit permission or self-service policy", async () => {
    const { guard: g } = guard();
    await expect(g.canActivate(context(request("GET")))).rejects.toThrow();
  });
  it("enforces permission checks on the server even when the UI is bypassed", async () => {
    const { guard: g } = guard();
    await expect(
      g.canActivate(
        context(request("POST", headers()), {
          permissions: ["security.roles.manage"],
        }),
      ),
    ).rejects.toThrow();
  });
  it("denies stale step-up and unverified privileged sessions", async () => {
    const { guard: g } = guard({
      ...actor,
      permissions: ["staff.read"],
      mfaRequired: true,
      mfaVerified: false,
    });
    await expect(
      g.canActivate(context(request("GET"), { permissions: ["staff.read"] })),
    ).rejects.toThrow();
    const old = guard({
      ...actor,
      mfaVerified: true,
      stepUpAt: new Date(0).toISOString(),
    }).guard;
    await expect(
      old.canActivate(
        context(request("GET"), { sessionAccess: true, stepUp: true }),
      ),
    ).rejects.toThrow();
  });
  it("keeps password step-up mandatory when TOTP is disabled", async () => {
    vi.stubEnv("MFA_ENABLED", "false");
    expect(identityConfig().MFA_ENABLED).toBe(false);
    expect(stepUpSchema.parse({ password: "demo-password" })).toEqual({
      password: "demo-password",
    });
    const stale = guard({
      ...actor,
      mfaVerified: true,
      stepUpAt: null,
    }).guard;
    await expect(
      stale.canActivate(
        context(request("GET"), { sessionAccess: true, stepUp: true }),
      ),
    ).rejects.toThrow("Recent step-up required");
    const fresh = guard({
      ...actor,
      mfaVerified: true,
      stepUpAt: new Date().toISOString(),
    }).guard;
    await expect(
      fresh.canActivate(
        context(request("GET"), { sessionAccess: true, stepUp: true }),
      ),
    ).resolves.toBe(true);
  });
  it("does not authenticate attacker-selected session cookies or revoked sessions", async () => {
    const { guard: g, auth } = guard();
    vi.mocked(auth.resolve).mockRejectedValue(new Error("Revoked session"));
    await expect(
      g.canActivate(
        context(request("GET", { cookie: "retail_session=" + opaque() }), {
          sessionAccess: true,
        }),
      ),
    ).rejects.toThrow("Revoked session");
  });
});
describe("tamper evidence", () => {
  it("canonicalizes object keys and binds every record to its predecessor", () => {
    expect(canonical({ b: 2, a: 1 })).toBe(canonical({ a: 1, b: 2 }));
    const first = chainHash(key, "1", "0".repeat(64), { action: "sale" });
    expect(chainHash(key, "2", first, { action: "refund" })).not.toBe(
      chainHash(key, "2", first, { action: "sale" }),
    );
    expect(chainHash(key, "2", first, {})).not.toBe(
      chainHash(key, "2", "0".repeat(64), {}),
    );
  });
  it("binds versioned audit hashes to their key ID while retaining the legacy hash format", () => {
    const payload = { action: "rotation" }, previous = "0".repeat(64);
    const oldHash = chainHash(key, "1", previous, payload);
    expect(chainHashVersioned("b".repeat(64), "audit-v2", "2", oldHash, payload)).not.toBe(chainHashVersioned("b".repeat(64), "audit-v3", "2", oldHash, payload));
    expect(chainHash(key, "1", previous, payload)).toBe(oldHash);
  });
  it("drops authentication material, card fields and arbitrary nested metadata", () => {
    expect(
      sanitizeMetadata({
        password: "secret",
        token: "secret",
        cardNumber: "4111111111111111",
        nested: { secret: true },
        reason: "invalid_credentials",
        count: 2,
      }),
    ).toEqual({ reason: "invalid_credentials", count: 2 });
  });
});
describe("approval bypass prevention", () => {
  const requester = {
    ...actor,
    mfaVerified: true,
    stepUpAt: new Date().toISOString(),
  };
  const approver = randomUUID(),
    id = randomUUID(),
    target = randomUUID(),
    payload = { active: false, userId: target };
  function fixture(overrides: Record<string, unknown> = {}) {
    const row = {
      id,
      organization_id: org,
      requester_id: actor.userId,
      requester_session_id: actor.sessionId,
      approver_id: approver,
      approver_session_id: randomUUID(),
      branch_id: null,
      action: "staff.disable",
      target_id: target,
      payload_hash: approvalDigest("staff.disable", target, null, "0", payload),
      amount: "0",
      expires_at: new Date(Date.now() + 60000),
      status: "approved",
      ...overrides,
    };
    const query = vi.fn(async (text: string) =>
      text.includes("approval_policies")
        ? [{ threshold: "0" }]
        : text.includes("FROM identity.approvals")
          ? [row]
          : text.includes("FROM identity.user_sessions")
            ? [{ id: row.approver_session_id }]
            : [],
    );
    const auth = {
      grants: vi
        .fn()
        .mockResolvedValue([
          { permission: "security.approvals.approve", branchId: null },{permission:"staff.manage",branchId:null}
        ]),
    } as unknown as AuthService;
    return {
      service: new Approvals(auth),
      tx: { query } as unknown as Sql,
      query,
    };
  }
  it.each([
    { requester_id: randomUUID() },
    { requester_session_id: randomUUID() },
    { approver_id: actor.userId },
    { branch_id: otherBranch },
    { status: "consumed" },
    { status: "pending" },
    { expires_at: new Date(0) },
    { payload_hash: digest("changed") },
  ])(
    "rejects mismatched, expired, self-approved or reused approvals %j",
    async (override) => {
      const f = fixture(override);
      await expect(
        f.service.consume(
          f.tx,
          requester,
          "staff.disable",
          target,
          null,
          payload,
          id,
        ),
      ).rejects.toThrow();
      expect(
        f.query.mock.calls.some((call) =>
          call[0].includes("status='consumed'"),
        ),
      ).toBe(false);
    },
  );
  it("requires approval even when a client omits the approval ID", async () => {
    const f = fixture();
    await expect(
      f.service.consume(
        f.tx,
        requester,
        "staff.disable",
        target,
        null,
        payload,
        undefined,
      ),
    ).rejects.toThrow();
  });
  it('consumes an approved matching operation inside the supplied transaction',async()=>{const f=fixture();expect(await f.service.consume(f.tx,requester,'staff.disable',target,null,payload,id)).toBe(id);expect(f.query.mock.calls.some(call=>call[0].includes("status='consumed'"))).toBe(true);});
  it('binds monetary amounts into the approval digest without float conversion',()=>{expect(approvalDigest('finance.post',target,branch,'100.0000',payload)).not.toBe(approvalDigest('finance.post',target,branch,'100.0001',payload));});
});
describe('reset request privacy and feature gate',()=>{
  it('queues known and unknown account requests without looking up the account in the HTTP path',async()=>{
    const {AuthService}=await import('./auth.service.js');
    const store={query:vi.fn()},throttle={check:vi.fn()},mail={configured:vi.fn(()=>true),enqueueRequest:vi.fn()};
    const service=new AuthService(store as unknown as ConstructorParameters<typeof AuthService>[0],null as unknown as ConstructorParameters<typeof AuthService>[1],null as unknown as ConstructorParameters<typeof AuthService>[2],throttle as unknown as ConstructorParameters<typeof AuthService>[3],mail as unknown as ConstructorParameters<typeof AuthService>[4]);
    const req={} as IdentityRequest,res={} as Response;
    const known=await service.forgot('RETAIL','known@example.invalid',req,res,randomUUID());
    const unknown=await service.forgot('RETAIL','unknown@example.invalid',req,res,randomUUID());
    expect(known).toEqual(unknown);expect(store.query).not.toHaveBeenCalled();expect(mail.enqueueRequest).toHaveBeenCalledTimes(2);
    mail.configured.mockReturnValue(false);await expect(service.forgot('RETAIL','known@example.invalid',req,res,randomUUID())).rejects.toThrow();expect(mail.enqueueRequest).toHaveBeenCalledTimes(2);
  });
});

describe('approver operation authority',()=>{it('does not let a branch POS supervisor approve role, staff or finance changes',async()=>{const {canApprove}=await import('./approval-policy.js');const supervisor={branchId:branch,permissions:['security.approvals.approve','pos.refunds.create'],globalPermissions:[]};expect(canApprove(supervisor,'pos.refunds.create',branch)).toBe(true);expect(canApprove(supervisor,'pos.refunds.create',otherBranch)).toBe(false);expect(canApprove(supervisor,'security.role.assign',branch)).toBe(false);expect(canApprove(supervisor,'staff.disable',branch)).toBe(false);expect(canApprove(supervisor,'finance.post',branch)).toBe(false);});});
