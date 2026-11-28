import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createHash, generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OfflineJournal, offlineSnapshotValid } from "./offline-journal.js";
import { createCatalogSnapshot, createOfflineAuthorization } from "./offline-security.js";
import { EdgeSyncWorker } from "./edge-worker.js";

describe("durable offline branch journal", () => {
  it("preserves a tampered payload as a conflict before any synchronization", async () => {
    const dir = mkdtempSync(join(tmpdir(), "retail-edge-integrity-"));
    const journal = new OfflineJournal(join(dir, "edge.db"));
    try {
      journal.enqueueSale({ id: "33333333-3333-4333-8333-333333333333", organizationId: "org", branchId: "branch", terminalId: "terminal", cashierId: "cashier", shiftId: "shift", sequence: 1, payload: { cashAmount: "10.00" } });
      journal.db.prepare("UPDATE offline_sales SET payload=?").run(JSON.stringify({ cashAmount: "999.00" }));
      const result = await new EdgeSyncWorker(journal, { apiBaseUrl: "https://127.0.0.1:1" }).runOnce();
      expect(result).toEqual({ synced: 0, conflicts: 1 });
      expect(journal.db.prepare("SELECT state,last_error FROM edge_outbox").get()).toMatchObject({ state: "CONFLICT", last_error: "offline payload integrity mismatch" });
      expect(journal.db.prepare("SELECT count(*) AS n FROM offline_sales").get()).toMatchObject({ n: 1 });
    } finally { journal.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("stores deterministic retry codes instead of transport exception text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "retail-edge-retry-code-"));
    const journal = new OfflineJournal(join(dir, "edge.db"));
    try {
      const id = "33333333-3333-4333-8333-333333333334";
      journal.enqueueSale({ id, organizationId: "org", branchId: "branch", terminalId: "terminal", cashierId: "cashier", shiftId: "shift", sequence: 1, payload: { saleId: id } });
      const result = await new EdgeSyncWorker(journal, { apiBaseUrl: "https://127.0.0.1:1", retryBaseMs: 10 }).runOnce();
      expect(result).toEqual({ synced: 0, conflicts: 1 });
      expect(journal.db.prepare("SELECT state,attempts,last_error FROM edge_outbox WHERE sale_id=?").get(id)).toEqual({ state: "PENDING", attempts: 1, last_error: "EDGE_SYNC_TRANSPORT_UNAVAILABLE" });
    } finally { journal.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("persists a sale/outbox atomically and survives reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "retail-edge-")), file = join(dir, "edge.db");
    const sale = { id: "11111111-1111-4111-8111-111111111111", organizationId: "org", branchId: "branch", terminalId: "terminal", cashierId: "cashier", shiftId: "shift", sequence: 1, payload: { total: "10.0000", tender: "cash" } };
    const first = new OfflineJournal(file); first.enqueueSale(sale); expect(first.pending()).toHaveLength(1); first.close();
    const second = new OfflineJournal(file); expect(second.pending()[0].id).toBe(sale.id); second.markInFlight(sale.id); second.markConflict(sale.id, "central stock conflict"); expect(second.pending()).toHaveLength(0); second.close(); rmSync(dir, { recursive: true, force: true });
  });
  it("recovers an abandoned in-flight sync after process restart without changing its idempotency identity", () => {
    const dir = mkdtempSync(join(tmpdir(), "retail-edge-crash-recovery-")), file = join(dir, "edge.db"), id = "44444444-4444-4444-8444-444444444444";
    const first = new OfflineJournal(file);
    first.enqueueSale({ id, organizationId:"org",branchId:"branch",terminalId:"terminal",cashierId:"cashier",shiftId:"shift",sequence:1,payload:{saleId:id,idempotencyKey:id} });
    first.markInFlight(id);
    first.db.prepare("UPDATE edge_outbox SET next_attempt_at=? WHERE sale_id=?").run(new Date(Date.now()-5000).toISOString(),id);
    first.close();
    const restarted = new OfflineJournal(file);
    try {
      expect(restarted.recoverInFlight(1000)).toBe(1);
      expect(restarted.pending().map(row => ({id:row.id,state:row.state,attempts:row.attempts}))).toEqual([{id,state:"PENDING",attempts:1}]);
      expect(restarted.db.prepare("SELECT state FROM offline_sales WHERE id=?").get(id)).toEqual({state:"PENDING"});
    } finally { restarted.close(); rmSync(dir,{recursive:true,force:true}); }
  });
  it("retries a reconciled conflict only with current trusted scoped signed artifacts and keeps a local resolution audit", () => {
    const dir=mkdtempSync(join(tmpdir(),"retail-edge-conflict-resolution-")),journal=new OfflineJournal(join(dir,"edge.db")),pair=generateKeyPairSync("ed25519"),privateKey=pair.privateKey.export({format:"pem",type:"pkcs8"}).toString(),publicKey=pair.publicKey.export({format:"pem",type:"spki"}).toString(),id="55555555-5555-4555-8555-555555555555",now=Date.now();
    const auth=createOfflineAuthorization({organizationId:"org",branchId:"branch",terminalId:"terminal",cashierId:"cashier",permissions:["pos.sales.create"],issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+60000).toISOString()},privateKey,"key-a");
    const snapshot=createCatalogSnapshot({organizationId:"org",branchId:"branch",version:"v1",generatedAt:new Date(now).toISOString(),expiresAt:new Date(now+60000).toISOString(),products:[{id:"product"}],prices:[{product_id:"product",price:"10.0000",tax_bps:0,tax_inclusive:true}],taxRules:[],stock:[]},privateKey,"key-a");
    try {
      journal.provisionTrustedKey("key-a",publicKey);journal.cacheAuthorization(auth,publicKey,"org","branch","terminal","cashier");journal.cacheSnapshot(snapshot,publicKey,"org","branch");
      journal.enqueueSale({id,organizationId:"org",branchId:"branch",terminalId:"terminal",cashierId:"cashier",shiftId:"shift",sequence:1,payload:{saleId:id,idempotencyKey:id,terminalId:"terminal",snapshotVersion:"v1",snapshotHash:createHash("sha256").update(snapshot).digest("hex"),lines:[{productId:"product"}]}});journal.markConflict(id,"central stock conflict");
      expect(journal.resolveConflict(id,"Stock replenished and conflict reviewed")).toEqual({id,state:"PENDING"});
      expect(journal.db.prepare("SELECT state,attempts,last_error FROM edge_outbox WHERE sale_id=?").get(id)).toEqual({state:"PENDING",attempts:0,last_error:null});
      expect(journal.db.prepare("SELECT previous_error,resolution_reason FROM edge_conflict_events WHERE sale_id=?").get(id)).toEqual({previous_error:"central stock conflict",resolution_reason:"Stock replenished and conflict reviewed"});
      journal.revokeTrustedKey("key-a");journal.markConflict(id,"key revoked");
      expect(()=>journal.resolveConflict(id,"Retry after presumed trust refresh")).toThrow(/not trusted/);
    } finally {journal.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("defers the central retry acknowledgement until the sale is durably synced locally", () => {
    const dir=mkdtempSync(join(tmpdir(),"retail-edge-remote-conflict-ack-")),journal=new OfflineJournal(join(dir,"edge.db")),id="88888888-8888-4888-8888-888888888888";
    try {
      journal.enqueueSale({id,organizationId:"org",branchId:"branch",terminalId:"terminal",cashierId:"cashier",shiftId:"shift",sequence:1,payload:{saleId:id,idempotencyKey:id,terminalId:"terminal",shiftId:"shift",snapshotVersion:"v1",snapshotHash:"a".repeat(64),lines:[{productId:"product",quantity:"1"}],cashAmount:"10.00"}});
      journal.queueRemoteResolutionAck(id);
      expect(journal.pendingRemoteResolutionAcks()).toEqual([]);
      journal.markInFlight(id);journal.markSynced(id);
      expect(journal.pendingRemoteResolutionAcks()).toEqual([{sale_id:id}]);
      journal.markRemoteResolutionAck(id);
      expect(journal.pendingRemoteResolutionAcks()).toEqual([]);
    } finally {journal.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("rotates trusted signing keys with new immutable IDs and keeps revoked IDs revoked", () => {
    const dir=mkdtempSync(join(tmpdir(),"retail-edge-key-rotation-")),journal=new OfflineJournal(join(dir,"edge.db"));
    const firstPair=generateKeyPairSync("ed25519"), secondPair=generateKeyPairSync("ed25519");
    const first=firstPair.publicKey.export({format:"pem",type:"spki"}).toString(), firstPrivate=firstPair.privateKey.export({format:"pem",type:"pkcs8"}).toString();
    const second=secondPair.publicKey.export({format:"pem",type:"spki"}).toString(), secondPrivate=secondPair.privateKey.export({format:"pem",type:"pkcs8"}).toString();
    try {
      journal.provisionTrustedKey("signing-2026-a",first);
      expect(()=>journal.provisionTrustedKey("signing-2026-a",second)).toThrow(/immutable/);
      journal.provisionTrustedKey("signing-2026-b",second);
      const now=Date.now(), authInput={organizationId:"org",branchId:"branch",terminalId:"terminal",cashierId:"cashier",permissions:["pos.sales.create"],issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+60000).toISOString()};
      const oldAuthorization=createOfflineAuthorization(authInput,firstPrivate,"signing-2026-a"), newAuthorization=createOfflineAuthorization(authInput,secondPrivate,"signing-2026-b");
      journal.cacheAuthorization(oldAuthorization,first,"org","branch","terminal","cashier");
      journal.cacheAuthorization(newAuthorization,second,"org","branch","terminal","cashier");
      expect(journal.db.prepare("SELECT key_id FROM edge_cache WHERE kind='authorization'").get()).toEqual({key_id:"trusted"});
      journal.revokeTrustedKey("signing-2026-a");
      expect(()=>journal.cacheAuthorization(oldAuthorization,first,"org","branch","terminal","cashier")).toThrow(/not trusted/);
      expect(()=>journal.cacheAuthorization(newAuthorization,second,"org","branch","terminal","cashier")).not.toThrow();
      expect(()=>journal.provisionTrustedKey("signing-2026-a",first)).toThrow(/revoked/i);
      expect(journal.db.prepare("SELECT key_id,active FROM edge_keyring ORDER BY key_id").all()).toEqual([{key_id:"signing-2026-a",active:0},{key_id:"signing-2026-b",active:1}]);
    } finally {journal.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("fails closed for expired catalog/authorization snapshots", () => {
    expect(offlineSnapshotValid(new Date(Date.now() + 1000).toISOString())).toBe(true);
    expect(offlineSnapshotValid(new Date(Date.now() - 1000).toISOString())).toBe(false);
  });
  it("rejects a new offline sale after signed authorization expiry with a stable code", () => {
    const dir=mkdtempSync(join(tmpdir(),"retail-edge-expired-auth-")),journal=new OfflineJournal(join(dir,"edge.db")),pair=generateKeyPairSync("ed25519"),privateKey=pair.privateKey.export({format:"pem",type:"pkcs8"}).toString(),publicKey=pair.publicKey.export({format:"pem",type:"spki"}).toString(),id="66666666-6666-4666-8666-666666666666",now=Date.now();
    const authorization=createOfflineAuthorization({organizationId:"org",branchId:"branch",terminalId:"terminal",cashierId:"cashier",permissions:["pos.sales.create"],issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+1000).toISOString()},privateKey,"key-expiry");
    const snapshot=createCatalogSnapshot({organizationId:"org",branchId:"branch",version:"v-expiry",generatedAt:new Date(now).toISOString(),expiresAt:new Date(now+60000).toISOString(),products:[{id:"product"}],prices:[{product_id:"product",price:"10.0000",tax_bps:0,tax_inclusive:true}],taxRules:[],stock:[]},privateKey,"key-expiry");
    try {
      journal.provisionTrustedKey("key-expiry",publicKey);journal.cacheAuthorization(authorization,publicKey,"org","branch","terminal","cashier");journal.cacheSnapshot(snapshot,publicKey,"org","branch");
      vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(now+1500);
      expect(()=>journal.recordCashSale({saleId:id,sequence:1,organizationId:"org",branchId:"branch",terminalId:"terminal",cashierId:"cashier",shiftId:"shift",authorization,snapshot,publicKey,lines:[{productId:"product",quantity:"1"}],cashAmount:"10.00"})).toThrow(expect.objectContaining({code:"OFFLINE_AUTHORIZATION_EXPIRED"}));
      expect(journal.db.prepare("SELECT count(*) AS n FROM offline_sales").get()).toEqual({n:0});
    } finally {vi.useRealTimers();journal.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("preserves a legitimately journaled sale after authorization expires and the journal is reopened", () => {
    const dir=mkdtempSync(join(tmpdir(),"retail-edge-expiry-restart-")),file=join(dir,"edge.db"),journal=new OfflineJournal(file),pair=generateKeyPairSync("ed25519"),privateKey=pair.privateKey.export({format:"pem",type:"pkcs8"}).toString(),publicKey=pair.publicKey.export({format:"pem",type:"spki"}).toString(),id="77777777-7777-4777-8777-777777777777",now=Date.now();
    const authorization=createOfflineAuthorization({organizationId:"org",branchId:"branch",terminalId:"terminal",cashierId:"cashier",permissions:["pos.sales.create"],issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+5000).toISOString()},privateKey,"key-expiry-restart");
    const snapshot=createCatalogSnapshot({organizationId:"org",branchId:"branch",version:"v-expiry-restart",generatedAt:new Date(now).toISOString(),expiresAt:new Date(now+60000).toISOString(),products:[{id:"product"}],prices:[{product_id:"product",price:"10.0000",tax_bps:0,tax_inclusive:true}],taxRules:[],stock:[]},privateKey,"key-expiry-restart");
    let reopened:OfflineJournal|undefined;
    try {
      journal.provisionTrustedKey("key-expiry-restart",publicKey);journal.cacheAuthorization(authorization,publicKey,"org","branch","terminal","cashier");journal.cacheSnapshot(snapshot,publicKey,"org","branch");
      journal.recordCashSale({saleId:id,sequence:1,organizationId:"org",branchId:"branch",terminalId:"terminal",cashierId:"cashier",shiftId:"shift",authorization,snapshot,publicKey,lines:[{productId:"product",quantity:"1"}],cashAmount:"10.00"});journal.close();
      vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(now+6000);reopened=new OfflineJournal(file);
      expect(reopened.pending().map(row=>({id:row.id,state:row.state}))).toEqual([{id,state:"PENDING"}]);
      expect(reopened.db.prepare("SELECT state,payload_hash FROM offline_sales WHERE id=?").get(id)).toMatchObject({state:"PENDING",payload_hash:expect.any(String)});
      expect(reopened.cached("authorization")).toBeUndefined();
    } finally {vi.useRealTimers();reopened?.close();try{journal.close();}catch{/* closed before reopening */}rmSync(dir,{recursive:true,force:true});}
  });
  it("fails closed after a persisted wall-clock rollback instead of extending artifact validity", () => {
    const dir=mkdtempSync(join(tmpdir(),"retail-edge-clock-rollback-")),journal=new OfflineJournal(join(dir,"edge.db")),now=Date.now();
    try {
      vi.useFakeTimers({toFake:["Date"]});journal.db.prepare("INSERT INTO edge_meta(key,value) VALUES('last_trusted_wall_clock',?)").run(new Date(now+120000).toISOString());
      expect(()=>journal.cached("authorization")).toThrow(expect.objectContaining({code:"OFFLINE_CLOCK_ROLLBACK"}));
      expect(journal.db.prepare("SELECT count(*) AS n FROM offline_sales").get()).toEqual({n:0});
    } finally {journal.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("caches only verified scoped authorization and snapshots before journaling cash", () => {
    const dir = mkdtempSync(join(tmpdir(), "retail-edge-cache-")), file = join(dir, "edge.db"), pair = generateKeyPairSync("ed25519"), privateKey = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(), publicKey = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
    const auth = createOfflineAuthorization({ organizationId: "org", branchId: "branch", terminalId: "terminal", cashierId: "cashier", permissions: ["pos.sales.create"], issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString() }, privateKey);
    const snapshot = createCatalogSnapshot({ organizationId: "org", branchId: "branch", version: "v1", generatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(), products: [], prices: [{ product_id: "product", price: "10.0000", tax_bps: 0, tax_inclusive: true }], taxRules: [], stock: [] }, privateKey);
    const journal = new OfflineJournal(file); journal.provisionTrustedKey("default", publicKey); journal.cacheAuthorization(auth, publicKey, "org", "branch", "terminal", "cashier"); journal.cacheSnapshot(snapshot, publicKey, "org", "branch"); journal.recordCashSale({ saleId: "22222222-2222-4222-8222-222222222222", sequence: 1, organizationId: "org", branchId: "branch", terminalId: "terminal", cashierId: "cashier", shiftId: "shift", authorization: auth, snapshot, publicKey, lines: [{ productId: "product", quantity: "1" }], cashAmount: "10.00" }); expect(journal.pending()).toHaveLength(1); journal.close(); rmSync(dir, { recursive: true, force: true });
  });
});
