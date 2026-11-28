import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { OfflinePolicyError, verifyOfflineEnvelope, type OfflineAuthorization, type CatalogSnapshot } from "./offline-security.js";
const units = (value: string) => { const [whole = "0", fraction = ""] = value.split("."); return BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, "0").slice(0, 4)); };

export type OfflineOutboxState = "PENDING" | "IN_FLIGHT" | "SYNCED" | "CONFLICT";
export type OfflineIdentity = { organizationId: string; branchId: string; terminalId: string; deviceId: string; cashierId: string; shiftId: string; expiresAt: string };

/** Durable branch-edge journal. It is deliberately independent of browser storage. */
export class OfflineJournal {
  readonly db: DatabaseSync;
  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS edge_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS edge_keyring(key_id TEXT PRIMARY KEY, public_key TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, enrolled_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS edge_cache(kind TEXT PRIMARY KEY, token TEXT NOT NULL, key_id TEXT NOT NULL, expires_at TEXT NOT NULL, organization_id TEXT NOT NULL, branch_id TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS offline_sales(id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, branch_id TEXT NOT NULL, terminal_id TEXT NOT NULL, cashier_id TEXT NOT NULL, shift_id TEXT NOT NULL, payload TEXT NOT NULL, payload_hash TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('PENDING','IN_FLIGHT','SYNCED','CONFLICT')), created_at TEXT NOT NULL, synced_at TEXT);
      CREATE TABLE IF NOT EXISTS edge_outbox(id TEXT PRIMARY KEY, sale_id TEXT NOT NULL UNIQUE REFERENCES offline_sales(id), sequence INTEGER NOT NULL UNIQUE, state TEXT NOT NULL CHECK(state IN ('PENDING','IN_FLIGHT','SYNCED','CONFLICT')), attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL, last_error TEXT);
      CREATE TABLE IF NOT EXISTS edge_conflict_events(id INTEGER PRIMARY KEY AUTOINCREMENT, sale_id TEXT NOT NULL, previous_error TEXT NOT NULL, resolution_reason TEXT NOT NULL, previous_attempts INTEGER NOT NULL, resolved_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS edge_conflict_dispositions(sale_id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state='VOIDED'), reason TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS edge_conflict_remote_acks(sale_id TEXT PRIMARY KEY, acknowledged INTEGER NOT NULL DEFAULT 0 CHECK(acknowledged IN (0,1)), created_at TEXT NOT NULL);`);
  }
  close() { this.db.close(); }
  /** Persist a monotonic wall-clock high-water mark so a local clock rollback
   * cannot extend the validity of signed offline artifacts after restart. */
  private trustedNow() {
    const wallClock = Date.now();
    const row = this.db.prepare("SELECT value FROM edge_meta WHERE key='last_trusted_wall_clock'").get() as { value?: string } | undefined;
    const previous = row?.value ? Date.parse(row.value) : 0;
    if (!Number.isFinite(previous) || wallClock + 30_000 < previous) throw new OfflinePolicyError("OFFLINE_CLOCK_ROLLBACK", "Device clock moved backwards; reconnect to verify time");
    const trusted = Math.max(wallClock, previous);
    this.db.prepare("INSERT INTO edge_meta(key,value) VALUES('last_trusted_wall_clock',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(new Date(trusted).toISOString());
    return trusted;
  }
  setIdentity(identity: OfflineIdentity) { this.db.prepare("INSERT INTO edge_meta(key,value) VALUES('identity',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(identity)); }
  identity(): OfflineIdentity | null { const row = this.db.prepare("SELECT value FROM edge_meta WHERE key='identity'").get() as { value?: string } | undefined; return row?.value ? JSON.parse(row.value) as OfflineIdentity : null; }
  provisionTrustedKey(keyId: string, publicKey: string) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(keyId) || !publicKey.includes("PUBLIC KEY")) throw new Error("Invalid trusted signing key");
    const existing = this.db.prepare("SELECT public_key,active FROM edge_keyring WHERE key_id=?").get(keyId) as { public_key:string; active:number } | undefined;
    if (existing) {
      // Key IDs are immutable. Rotation enrolls a new ID; a revoked ID can
      // never be silently rebound or reactivated by daemon restart.
      if (existing.public_key !== publicKey) throw new Error("Trusted key ID is immutable; rotation requires a new key ID");
      if (!existing.active) throw new Error("Revoked signing key cannot be re-enrolled");
      return;
    }
    this.db.prepare("INSERT INTO edge_keyring(key_id,public_key,enrolled_at) VALUES(?,?,?)").run(keyId, publicKey, new Date().toISOString());
  }
  revokeTrustedKey(keyId: string) { this.db.prepare("UPDATE edge_keyring SET active=0 WHERE key_id=?").run(keyId); }
  private trustedKey(token: string) { const raw = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as { keyId?: string }; if (!raw.keyId) throw new Error("Unknown signing key"); const row = this.db.prepare("SELECT public_key FROM edge_keyring WHERE key_id=? AND active=1").get(raw.keyId) as { public_key?: string } | undefined; if (!row?.public_key) throw new Error("Signing key is not trusted"); return row.public_key; }
  cacheAuthorization(token: string, publicKey: string, organizationId: string, branchId: string, terminalId: string, cashierId: string) {
    const value = verifyOfflineEnvelope<OfflineAuthorization>(token, this.trustedKey(token), "offline-authorization", this.trustedNow(), organizationId, branchId);
    if (value.terminalId !== terminalId || value.cashierId !== cashierId || !value.permissions.includes("pos.sales.create")) throw new Error("Offline authorization scope denied");
    this.db.prepare("INSERT INTO edge_cache(kind,token,key_id,expires_at,organization_id,branch_id,updated_at) VALUES('authorization',?,?,?,?,?,?) ON CONFLICT(kind) DO UPDATE SET token=excluded.token,key_id=excluded.key_id,expires_at=excluded.expires_at,organization_id=excluded.organization_id,branch_id=excluded.branch_id,updated_at=excluded.updated_at").run(token, "trusted", value.expiresAt, organizationId, branchId, new Date().toISOString());
    return value;
  }
  cacheSnapshot(token: string, publicKey: string, organizationId: string, branchId: string) {
    const value = verifyOfflineEnvelope<CatalogSnapshot>(token, this.trustedKey(token), "catalog-snapshot", this.trustedNow(), organizationId, branchId);
    this.db.prepare("INSERT INTO edge_cache(kind,token,key_id,expires_at,organization_id,branch_id,updated_at) VALUES('snapshot',?,?,?,?,?,?) ON CONFLICT(kind) DO UPDATE SET token=excluded.token,key_id=excluded.key_id,expires_at=excluded.expires_at,organization_id=excluded.organization_id,branch_id=excluded.branch_id,updated_at=excluded.updated_at").run(token, "trusted", value.expiresAt, organizationId, branchId, new Date().toISOString());
    return value;
  }
  cached(kind: "authorization" | "snapshot") { return this.db.prepare("SELECT token,expires_at,organization_id,branch_id FROM edge_cache WHERE kind=? AND expires_at>?").get(kind, new Date(this.trustedNow()).toISOString()) as { token: string; expires_at: string; organization_id: string; branch_id: string } | undefined; }
  recordCashSale(input: { saleId: string; sequence: number; organizationId: string; branchId: string; terminalId: string; cashierId: string; shiftId: string; authorization: string; snapshot: string; publicKey: string; lines: { productId: string; quantity: string }[]; cashAmount: string }) {
    const trustedNow = this.trustedNow();
    const auth = verifyOfflineEnvelope<OfflineAuthorization>(input.authorization, this.trustedKey(input.authorization), "offline-authorization", trustedNow, input.organizationId, input.branchId);
    if (auth.terminalId !== input.terminalId || auth.cashierId !== input.cashierId || !auth.permissions.includes("pos.sales.create")) throw new Error("Offline authorization denied");
    const snapshot = verifyOfflineEnvelope<CatalogSnapshot>(input.snapshot, this.trustedKey(input.snapshot), "catalog-snapshot", trustedNow, input.organizationId, input.branchId);
    const prices = new Map(snapshot.prices.map((p) => [String((p as { product_id: string }).product_id), p as { price: string; tax_bps: number; tax_inclusive: boolean }]));
    let total = 0n;
    for (const line of input.lines) { const price = prices.get(line.productId); if (!price) throw new Error("Product is not in signed snapshot"); const quantity = units(line.quantity); const base = (units(price.price) * quantity) / 10000n; total += price.tax_inclusive ? base : base + (base * BigInt(price.tax_bps)) / 10000n; }
    if (total !== units(input.cashAmount)) throw new Error("Offline cash amount does not match signed snapshot pricing");
    return this.enqueueSale({ id: input.saleId, organizationId: input.organizationId, branchId: input.branchId, terminalId: input.terminalId, cashierId: input.cashierId, shiftId: input.shiftId, sequence: input.sequence, payload: { saleId: input.saleId, idempotencyKey: input.saleId, terminalId: input.terminalId, shiftId: input.shiftId, snapshotVersion: snapshot.version, snapshotHash: createHash("sha256").update(input.snapshot).digest("hex"), lines: input.lines, cashAmount: input.cashAmount } });
  }
  enqueueSale(sale: { id: string; organizationId: string; branchId: string; terminalId: string; cashierId: string; shiftId: string; sequence: number; payload: unknown }) {
    const payload = JSON.stringify(sale.payload), hash = createHash("sha256").update(payload).digest("hex"), now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO offline_sales(id,organization_id,branch_id,terminal_id,cashier_id,shift_id,payload,payload_hash,state,created_at) VALUES(?,?,?,?,?,?,?,?,'PENDING',?)").run(sale.id, sale.organizationId, sale.branchId, sale.terminalId, sale.cashierId, sale.shiftId, payload, hash, now);
      this.db.prepare("INSERT INTO edge_outbox(id,sale_id,sequence,state,next_attempt_at) VALUES(?,?,?,?,?)").run(sale.id, sale.id, sale.sequence, "PENDING", now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { id: sale.id, payloadHash: hash, state: "PENDING" as const };
  }
  pending(limit = 50) { return this.db.prepare("SELECT * FROM offline_sales JOIN edge_outbox ON edge_outbox.sale_id=offline_sales.id WHERE edge_outbox.state IN ('PENDING','IN_FLIGHT') AND edge_outbox.next_attempt_at<=? ORDER BY edge_outbox.sequence LIMIT ?").all(new Date().toISOString(), limit); }
  recoverInFlight(maxAgeMs = 120_000) { const cutoff = new Date(Date.now() - maxAgeMs).toISOString(); const recovered = this.db.prepare("UPDATE edge_outbox SET state='PENDING',next_attempt_at=? WHERE state='IN_FLIGHT' AND next_attempt_at<?").run(new Date().toISOString(), cutoff).changes; this.db.prepare("UPDATE offline_sales SET state='PENDING' WHERE state='IN_FLIGHT' AND id IN (SELECT sale_id FROM edge_outbox WHERE state='PENDING')").run(); return recovered; }
  markInFlight(id: string) { this.db.prepare("UPDATE edge_outbox SET state='IN_FLIGHT',attempts=attempts+1 WHERE sale_id=? AND state='PENDING'").run(id); this.db.prepare("UPDATE offline_sales SET state='IN_FLIGHT' WHERE id=? AND state='PENDING'").run(id); }
  retry(id: string, error: string, baseMs = 1000) { const row = this.db.prepare("SELECT attempts FROM edge_outbox WHERE sale_id=?").get(id) as { attempts?: number } | undefined; const attempts = Number(row?.attempts ?? 1); const jitter = Math.floor(Math.random() * Math.max(250, baseMs / 2)); const delay = Math.min(300_000, baseMs * (2 ** Math.min(attempts, 8)) + jitter); this.db.prepare("UPDATE edge_outbox SET state='PENDING',last_error=?,next_attempt_at=? WHERE sale_id=?").run(error.slice(0, 500), new Date(Date.now() + delay).toISOString(), id); this.db.prepare("UPDATE offline_sales SET state='PENDING' WHERE id=?").run(id); }
  markSynced(id: string) { this.db.prepare("UPDATE edge_outbox SET state='SYNCED',last_error=NULL WHERE sale_id=?").run(id); this.db.prepare("UPDATE offline_sales SET state='SYNCED',synced_at=? WHERE id=?").run(new Date().toISOString(), id); }
  markConflict(id: string, error: string) { this.db.prepare("UPDATE edge_outbox SET state='CONFLICT',last_error=? WHERE sale_id=?").run(error.slice(0, 500), id); this.db.prepare("UPDATE offline_sales SET state='CONFLICT' WHERE id=?").run(id); }
  conflicts(limit = 100) { return this.db.prepare("SELECT s.id,s.organization_id,s.branch_id,s.terminal_id,s.cashier_id,s.shift_id,s.created_at,s.payload,s.payload_hash,o.attempts,o.last_error FROM offline_sales s JOIN edge_outbox o ON o.sale_id=s.id LEFT JOIN edge_conflict_dispositions d ON d.sale_id=s.id WHERE o.state='CONFLICT' AND d.sale_id IS NULL ORDER BY o.sequence LIMIT ?").all(limit) as Array<{id:string;organization_id:string;branch_id:string;terminal_id:string;cashier_id:string;shift_id:string;created_at:string;payload:string;payload_hash:string;attempts:number;last_error:string|null}>; }
  markVoided(id:string,reason:string) { this.db.prepare("INSERT INTO edge_conflict_dispositions(sale_id,state,reason,created_at) VALUES(?,'VOIDED',?,?) ON CONFLICT(sale_id) DO NOTHING").run(id,reason.slice(0,500),new Date().toISOString()); }
  queueRemoteResolutionAck(id:string) { this.db.prepare("INSERT INTO edge_conflict_remote_acks(sale_id,acknowledged,created_at) VALUES(?,0,?) ON CONFLICT(sale_id) DO NOTHING").run(id,new Date().toISOString()); }
  pendingRemoteResolutionAcks(limit=100) { return this.db.prepare("SELECT a.sale_id FROM edge_conflict_remote_acks a JOIN edge_outbox o ON o.sale_id=a.sale_id WHERE a.acknowledged=0 AND o.state='SYNCED' ORDER BY a.created_at LIMIT ?").all(limit) as Array<{sale_id:string}>; }
  markRemoteResolutionAck(id:string) { this.db.prepare("UPDATE edge_conflict_remote_acks SET acknowledged=1 WHERE sale_id=?").run(id); }
  /** Re-queues a conflict only after an operator records remediation. Integrity,
   * signature, scope, expiry, and trusted-key status are revalidated first. */
  resolveConflict(id: string, reason: string) {
    if (reason.trim().length < 10 || reason.length > 500) throw new Error("A 10-500 character conflict resolution reason is required");
    const row = this.db.prepare("SELECT s.*,o.state AS outbox_state,o.attempts,o.last_error FROM offline_sales s JOIN edge_outbox o ON o.sale_id=s.id WHERE s.id=?").get(id) as { id:string; organization_id:string; branch_id:string; terminal_id:string; cashier_id:string; payload:string; payload_hash:string; state:string; outbox_state:string; attempts:number; last_error:string|null } | undefined;
    if (!row || row.state !== "CONFLICT" || row.outbox_state !== "CONFLICT") throw new Error("Only a conflicted offline sale can be resolved");
    if (createHash("sha256").update(row.payload).digest("hex") !== row.payload_hash) throw new Error("Offline payload integrity mismatch; conflict cannot be retried");
    const authorization = this.cached("authorization"), snapshot = this.cached("snapshot");
    if (!authorization || !snapshot) throw new Error("Current signed authorization and catalog snapshot are required");
    const trustedNow = this.trustedNow();
    const auth = verifyOfflineEnvelope<OfflineAuthorization>(authorization.token, this.trustedKey(authorization.token), "offline-authorization", trustedNow, row.organization_id, row.branch_id);
    const catalog = verifyOfflineEnvelope<CatalogSnapshot>(snapshot.token, this.trustedKey(snapshot.token), "catalog-snapshot", trustedNow, row.organization_id, row.branch_id);
    if (auth.terminalId !== row.terminal_id || auth.cashierId !== row.cashier_id || !auth.permissions.includes("pos.sales.create")) throw new Error("Offline authorization scope denied");
    const payload = JSON.parse(row.payload) as { saleId?:string; idempotencyKey?:string; terminalId?:string; snapshotVersion?:string; snapshotHash?:string; lines?:{productId?:string}[] };
    if (payload.saleId !== row.id || payload.idempotencyKey !== row.id || payload.terminalId !== row.terminal_id || payload.snapshotVersion !== catalog.version || payload.snapshotHash !== createHash("sha256").update(snapshot.token).digest("hex") || !payload.lines?.length || payload.lines.some(line => !catalog.products.some(product => (product as { id?:string }).id === line.productId))) throw new Error("Offline sale does not match the current signed scope and catalog");
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO edge_conflict_events(sale_id,previous_error,resolution_reason,previous_attempts,resolved_at) VALUES(?,?,?,?,?)").run(id, row.last_error ?? "unknown conflict", reason.trim(), row.attempts, now);
      this.db.prepare("UPDATE edge_outbox SET state='PENDING',attempts=0,next_attempt_at=?,last_error=NULL WHERE sale_id=? AND state='CONFLICT'").run(now,id);
      this.db.prepare("UPDATE offline_sales SET state='PENDING' WHERE id=? AND state='CONFLICT'").run(id);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    return { id, state:"PENDING" as const };
  }
}

export function offlineSnapshotValid(expiresAt: string, now = Date.now()) { return Date.parse(expiresAt) > now; }
