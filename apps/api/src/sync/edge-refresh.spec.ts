import { createServer } from "node:http";
import { once } from "node:events";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OfflineJournal } from "./offline-journal.js";
import { createCatalogSnapshot, createOfflineAuthorization } from "./offline-security.js";
import { EdgeRefreshService } from "./edge-refresh.js";

describe("edge signed artifact refresh and signing key lifecycle", () => {
  it("refreshes under a rotated trusted key, survives revoking the old key, and fails closed when the active key is revoked", async () => {
    const dir=mkdtempSync(join(tmpdir(),"retail-edge-refresh-"));
    const journal=new OfflineJournal(join(dir,"edge.db"));
    const a=generateKeyPairSync("ed25519"), b=generateKeyPairSync("ed25519");
    const pem=(key:typeof a.publicKey)=>key.export({format:"pem",type:"spki"}).toString();
    const pubA=pem(a.publicKey),pubB=pem(b.publicKey);
    let active:{id:string;privateKey:typeof a.privateKey}={id:"signing-2026-a",privateKey:a.privateKey};
    const server=createServer((req,res)=>{
      if(req.headers.cookie!=="retail_session=disposable"||req.headers.origin!=="https://edge.acceptance.test"||req.headers["x-csrf-token"]!=="disposable-csrf"){
        res.writeHead(403,{"content-type":"application/json"}).end(JSON.stringify({error:"csrf_or_session_denied"}));return;
      }
      const now=Date.now(),common={organizationId:"org-a",branchId:"branch-a"};
      if(req.url==="/api/v1/sync/offline/authorization"&&req.method==="POST"){
        const authorization=createOfflineAuthorization({...common,terminalId:"terminal-a",cashierId:"cashier-a",permissions:["pos.sales.create"],issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+60000).toISOString()},active.privateKey,active.id);
        res.writeHead(201,{"content-type":"application/json"}).end(JSON.stringify({authorization,publicKey:active.id==="signing-2026-a"?pubA:pubB}));return;
      }
      if(req.url==="/api/v1/sync/offline/snapshot/branch-a"&&req.method==="GET"){
        const snapshot=createCatalogSnapshot({...common,version:active.id,generatedAt:new Date(now).toISOString(),expiresAt:new Date(now+60000).toISOString(),products:[],prices:[],taxRules:[],stock:[]},active.privateKey,active.id);
        res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({snapshot,publicKey:active.id==="signing-2026-a"?pubA:pubB}));return;
      }
      res.writeHead(404).end();
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");
    const address=server.address();if(!address||typeof address==="string")throw new Error("Test HTTP server did not bind a TCP port");
    const config={apiBaseUrl:`http://127.0.0.1:${address.port}`,branchId:"branch-a",terminalId:"terminal-a",cashierId:"cashier-a",organizationId:"org-a",cookie:"retail_session=disposable",origin:"https://edge.acceptance.test",csrfToken:"disposable-csrf",publicKey:pubA};
    const refresh=new EdgeRefreshService(journal,config);
    try {
      journal.provisionTrustedKey("signing-2026-a",pubA);
      expect((await refresh.refresh()).refreshed).toBe(true);
      expect(JSON.parse(Buffer.from(journal.cached("authorization")!.token,"base64url").toString()).keyId).toBe("signing-2026-a");

      journal.provisionTrustedKey("signing-2026-b",pubB);
      active={id:"signing-2026-b",privateKey:b.privateKey};config.publicKey=pubB;
      expect((await refresh.refresh()).refreshed).toBe(true);
      expect(JSON.parse(Buffer.from(journal.cached("authorization")!.token,"base64url").toString()).keyId).toBe("signing-2026-b");

      journal.revokeTrustedKey("signing-2026-a");
      expect((await refresh.refresh()).refreshed).toBe(true);
      journal.revokeTrustedKey("signing-2026-b");
      const rejected=await refresh.refresh();
      expect(rejected.refreshed).toBe(false);
      expect(rejected.error).toMatch(/not trusted/);
      expect(refresh.status().lastError).toMatch(/not trusted/);
      expect(JSON.parse(Buffer.from(journal.cached("authorization")!.token,"base64url").toString()).keyId).toBe("signing-2026-b");
    } finally {
      refresh.stop();journal.close();
      await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
      rmSync(dir,{recursive:true,force:true});
    }
  });
});
