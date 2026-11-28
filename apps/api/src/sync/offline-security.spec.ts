import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { createCatalogSnapshot, createOfflineAuthorization, verifyOfflineEnvelope, verifyOfflineEnvelopeWithKeyring } from "./offline-security.js";
describe("offline signed authorization and snapshots", () => {
  const pair = generateKeyPairSync("ed25519"), privateKey = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(), publicKey = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
  it("binds authorization to terminal/branch and fails closed on tampering/expiry", () => {
    const token = createOfflineAuthorization({ organizationId: "org", branchId: "branch", terminalId: "terminal", cashierId: "cashier", permissions: ["pos.sales.create"], issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }, privateKey, "k1");
    expect(verifyOfflineEnvelope(token, publicKey, "offline-authorization", Date.now(), "org", "branch").terminalId).toBe("terminal");
    expect(() => verifyOfflineEnvelope(token, publicKey, "offline-authorization", Date.now(), "other", "branch")).toThrow();
    const expired = createOfflineAuthorization({ organizationId: "org", branchId: "branch", terminalId: "terminal", cashierId: "cashier", permissions: [], issuedAt: new Date(Date.now() - 120_000).toISOString(), expiresAt: new Date(Date.now() - 60_000).toISOString() }, privateKey);
    expect(() => verifyOfflineEnvelope(expired, publicKey, "offline-authorization")).toThrow();
  });
  it("authenticates a versioned catalog snapshot", () => {
    const token = createCatalogSnapshot({ organizationId: "org", branchId: "branch", version: "v1", generatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), products: [], prices: [], taxRules: [], stock: [] }, privateKey, "k1");
    expect(verifyOfflineEnvelope(token, publicKey, "catalog-snapshot", Date.now(), "org", "branch").schemaVersion).toBe(1);
  });
  it("verifies signing-key overlap by immutable key ID and rejects retired IDs", () => {
    const old = generateKeyPairSync("ed25519"), next = generateKeyPairSync("ed25519");
    const oldPrivate = old.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const oldPublic = old.publicKey.export({ format: "pem", type: "spki" }).toString();
    const nextPrivate = next.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const nextPublic = next.publicKey.export({ format: "pem", type: "spki" }).toString();
    const payload = { organizationId: "org", branchId: "branch", terminalId: "terminal", cashierId: "cashier", permissions: ["pos.sales.create"], issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const oldToken = createOfflineAuthorization(payload, oldPrivate, "offline-2026-01");
    const newToken = createOfflineAuthorization(payload, nextPrivate, "offline-2026-11");
    const overlap = { "offline-2026-01": oldPublic, "offline-2026-11": nextPublic };
    expect(verifyOfflineEnvelopeWithKeyring(oldToken, overlap, "offline-authorization", Date.now(), "org", "branch").terminalId).toBe("terminal");
    expect(verifyOfflineEnvelopeWithKeyring(newToken, overlap, "offline-authorization", Date.now(), "org", "branch").terminalId).toBe("terminal");
    expect(() => verifyOfflineEnvelopeWithKeyring(oldToken, { "offline-2026-11": nextPublic }, "offline-authorization")).toThrow("unknown or retired");
  });
});
