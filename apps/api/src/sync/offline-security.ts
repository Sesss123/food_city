import { createPrivateKey, createPublicKey, randomUUID, sign, verify, type KeyObject } from "node:crypto";

type Envelope<T> = { keyId: string; algorithm: "Ed25519"; payload: T; signature: string };
export type OfflineAuthorization = { kind: "offline-authorization"; organizationId: string; branchId: string; terminalId: string; cashierId: string; permissions: string[]; issuedAt: string; expiresAt: string; nonce: string };
export type CatalogSnapshot = { kind: "catalog-snapshot"; schemaVersion: 1; organizationId: string; branchId: string; version: string; generatedAt: string; expiresAt: string; products: unknown[]; prices: unknown[]; taxRules: unknown[]; stock: unknown[] };
export type OfflineErrorCode = "OFFLINE_ENVELOPE_INVALID" | "OFFLINE_SIGNATURE_INVALID" | "OFFLINE_AUTHORIZATION_EXPIRED" | "OFFLINE_NOT_YET_VALID" | "OFFLINE_SCOPE_MISMATCH" | "OFFLINE_CLOCK_ROLLBACK";
export class OfflinePolicyError extends Error {
  constructor(readonly code: OfflineErrorCode, message: string) { super(message); this.name = "OfflinePolicyError"; }
}
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const decode = (value: string) => JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
const canonical = <T>(keyId: string, payload: T) => `${keyId}.${encode(payload)}`;
function privateKeyOf(value: string | KeyObject) { return typeof value === "string" ? createPrivateKey(value) : value; }
function publicKeyOf(value: string | KeyObject) { return typeof value === "string" ? createPublicKey(value) : value; }
export function signOfflineEnvelope<T>(payload: T, privateKey: string | KeyObject, keyId = "default"): string {
  const body = canonical(keyId, payload), signature = sign(null, Buffer.from(body), privateKeyOf(privateKey)).toString("base64url");
  return encode({ keyId, algorithm: "Ed25519", payload, signature } satisfies Envelope<T>);
}
export function verifyOfflineEnvelope<T>(token: string, publicKey: string | KeyObject, expectedKind: T extends CatalogSnapshot ? "catalog-snapshot" : "offline-authorization", now = Date.now(), expectedOrganization?: string, expectedBranch?: string): T {
  let envelope: Envelope<T>;
  try { envelope = decode(token) as Envelope<T>; } catch { throw new OfflinePolicyError("OFFLINE_ENVELOPE_INVALID", "Offline artifact is malformed"); }
  if (!envelope || typeof envelope.keyId !== "string" || typeof envelope.signature !== "string" || envelope.algorithm !== "Ed25519" || !envelope.payload || (envelope.payload as { kind?: string }).kind !== expectedKind) throw new OfflinePolicyError("OFFLINE_ENVELOPE_INVALID", "Offline artifact type is invalid");
  const body = canonical(envelope.keyId, envelope.payload);
  let validSignature = false;
  try { validSignature = verify(null, Buffer.from(body), publicKeyOf(publicKey), Buffer.from(envelope.signature, "base64url")); } catch { /* fail closed below */ }
  if (!validSignature) throw new OfflinePolicyError("OFFLINE_SIGNATURE_INVALID", "Offline artifact signature is invalid");
  const payload = envelope.payload as T & { expiresAt?: string; issuedAt?: string; generatedAt?: string; organizationId?: string; branchId?: string };
  const issuedAt = Date.parse(payload.issuedAt ?? payload.generatedAt ?? ""), expiresAt = Date.parse(payload.expiresAt ?? "");
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= issuedAt) throw new OfflinePolicyError("OFFLINE_ENVELOPE_INVALID", "Offline artifact timestamps are invalid");
  if (issuedAt > now + 30_000) throw new OfflinePolicyError("OFFLINE_NOT_YET_VALID", "Offline artifact is not valid yet");
  if (expiresAt <= now) throw new OfflinePolicyError("OFFLINE_AUTHORIZATION_EXPIRED", "Offline artifact expired");
  if (expectedOrganization && payload.organizationId !== expectedOrganization) throw new OfflinePolicyError("OFFLINE_SCOPE_MISMATCH", "Offline organization mismatch");
  if (expectedBranch && payload.branchId !== expectedBranch) throw new OfflinePolicyError("OFFLINE_SCOPE_MISMATCH", "Offline branch mismatch");
  return envelope.payload;
}
/** Verify an artifact using an overlap set; missing or retired IDs fail closed. */
export function verifyOfflineEnvelopeWithKeyring<T>(token: string, trustedKeys: Readonly<Record<string, string | KeyObject>>, expectedKind: T extends CatalogSnapshot ? "catalog-snapshot" : "offline-authorization", now = Date.now(), expectedOrganization?: string, expectedBranch?: string): T {
  let keyId: string | undefined;
  try { keyId = (decode(token) as { keyId?: string }).keyId; } catch { /* detailed malformed-token error below */ }
  const key = keyId ? trustedKeys[keyId] : undefined;
  if (!key) throw new OfflinePolicyError("OFFLINE_SIGNATURE_INVALID", "Offline signing key ID is unknown or retired");
  return verifyOfflineEnvelope<T>(token, key, expectedKind, now, expectedOrganization, expectedBranch);
}
export function createOfflineAuthorization(input: Omit<OfflineAuthorization, "kind" | "nonce">, privateKey: string | KeyObject, keyId = "default") { return signOfflineEnvelope({ ...input, kind: "offline-authorization", nonce: randomUUID() }, privateKey, keyId); }
export function createCatalogSnapshot(input: Omit<CatalogSnapshot, "kind" | "schemaVersion">, privateKey: string | KeyObject, keyId = "default") { return signOfflineEnvelope({ ...input, kind: "catalog-snapshot", schemaVersion: 1 }, privateKey, keyId); }
