import { createHash } from "node:crypto";
import { OfflineJournal } from "./offline-journal.js";

export type EdgeWorkerConfig = { apiBaseUrl: string; cookie?: string; origin?: string; maxAttempts?: number; retryBaseMs?: number };
type SessionHeaders = { cookie: string; csrfToken: string };
const mergeCookies = (cookie: string, setCookies: string[]) => {
  const jar = new Map(cookie.split(";").map(pair => { const index = pair.indexOf("="); return [pair.slice(0,index).trim(),pair.slice(index+1)] as const; }).filter(([name])=>name));
  for (const header of setCookies) { const pair = header.split(";")[0] ?? "", index = pair.indexOf("="); if (index > 0) jar.set(pair.slice(0,index),pair.slice(index+1)); }
  return [...jar].map(([name,value])=>`${name}=${value}`).join("; ");
};
function retryErrorCode(error: unknown) {
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return "EDGE_SYNC_TIMEOUT";
  if (error instanceof TypeError) return "EDGE_SYNC_TRANSPORT_UNAVAILABLE";
  return "EDGE_SYNC_RETRYABLE_FAILURE";
}

/** Restart-safe worker for the durable edge outbox. Central acknowledgements are required before SYNCED. */
export class EdgeSyncWorker {
  private stopped = false;
  private running = false;
  private cookie: string;
  constructor(private readonly journal: OfflineJournal, private readonly config: EdgeWorkerConfig) { this.cookie = config.cookie ?? ""; }
  stop() { this.stopped = true; }

  private async session(): Promise<SessionHeaders> {
    const response = await fetch(new URL("/api/v1/auth/csrf",this.config.apiBaseUrl),{signal:AbortSignal.timeout(10_000),headers:{...(this.cookie?{cookie:this.cookie}:{})}});
    if (!response.ok) throw new Error(`CSRF refresh failed: ${response.status}`);
    const body = await response.json() as {csrfToken?:string};
    if (!body.csrfToken) throw new Error("Missing synchronization CSRF token");
    this.cookie = mergeCookies(this.cookie,response.headers.getSetCookie());
    return {cookie:this.cookie,csrfToken:body.csrfToken};
  }

  private async conflictCommands(retryAuthorized:Set<string>) {
    for (const row of this.journal.conflicts()) {
      if (this.stopped) return;
      try {
        const headers=await this.session();
        const response=await fetch(new URL(`/api/v1/sync/offline/conflicts/${row.id}/command`,this.config.apiBaseUrl),{signal:AbortSignal.timeout(10_000),headers:{...(headers.cookie?{cookie:headers.cookie}:{})}});
        if (!response.ok) continue;
        const command=await response.json() as {status?:string;reason?:string|null};
        if(command.status==="VOIDED"){this.journal.markVoided(row.id,command.reason??"Supervisor void");continue;}
        if(command.status!=="RETRY_REQUESTED")continue;
        this.journal.resolveConflict(row.id,command.reason??"Supervisor authorized retry after stock verification");
        this.journal.queueRemoteResolutionAck(row.id); retryAuthorized.add(row.id);
      } catch { /* A conflict remains durable and is visible for retry on the next worker cycle. */ }
    }
  }

  private async acknowledge(id:string) {
    const headers=await this.session();
    const response=await fetch(new URL(`/api/v1/sync/offline/conflicts/${id}/acknowledge`,this.config.apiBaseUrl),{signal:AbortSignal.timeout(10_000),method:"POST",headers:{"content-type":"application/json","x-csrf-token":headers.csrfToken,...(headers.cookie?{cookie:headers.cookie}:{}),...(this.config.origin?{origin:this.config.origin}:{})},body:"{}"});
    if(!response.ok)throw new Error(`Conflict resolution acknowledgement failed: ${response.status}`);
    this.journal.markRemoteResolutionAck(id);
  }

  private async reportConflict(row:Record<string,unknown>, payload:string, payloadHash:string, attempts:number, responseBody:unknown) {
    const headers=await this.session();
    const body=typeof responseBody==="object"&&responseBody!==null?responseBody as {code?:unknown;message?:unknown}:{};
    const candidate=typeof body.code==="string"?body.code:"";
    const errorCode=/^[A-Z0-9_]{1,64}$/.test(candidate)?candidate:"OFFLINE_SYNC_CONFLICT";
    const safeError=errorCode==="INVENTORY_STOCK_UNAVAILABLE"?"Central stock was insufficient when the sale synchronized":"Central rejected the offline sale with a conflict";
    const report={saleId:String(row.id),branchId:String(row.branch_id),terminalId:String(row.terminal_id),cashierId:String(row.cashier_id),shiftId:String(row.shift_id),createdAt:String(row.created_at),payload,payloadHash,errorCode,error:safeError,attempts};
    const response=await fetch(new URL("/api/v1/sync/offline/conflicts",this.config.apiBaseUrl),{signal:AbortSignal.timeout(10_000),method:"POST",headers:{"content-type":"application/json","x-csrf-token":headers.csrfToken,...(headers.cookie?{cookie:headers.cookie}:{}),...(this.config.origin?{origin:this.config.origin}:{})},body:JSON.stringify(report)});
    return response.ok;
  }

  async runOnce() {
    if (this.stopped || this.running) return { synced: 0, conflicts: 0 };
    this.running = true;
    try {
      const retryAuthorized=new Set<string>();
      await this.conflictCommands(retryAuthorized);
      for(const pendingAck of this.journal.pendingRemoteResolutionAcks()) {
        if(this.stopped)break;
        try{await this.acknowledge(pendingAck.sale_id);}catch{/* Retain the durable ACK obligation for the next cycle. */}
      }
      const rows = this.journal.pending(50) as Array<Record<string, unknown>>;
      let synced = 0, conflicts = 0;
      for (const row of rows) {
        if (this.stopped) break;
        const id = String(row.id), attempts = Number(row.attempts ?? 0), payload=String(row.payload);
        const payloadHash=String(row.payload_hash);
        if (createHash("sha256").update(payload).digest("hex") !== payloadHash) { this.journal.markConflict(id, "offline payload integrity mismatch"); conflicts++; continue; }
        if (attempts >= (this.config.maxAttempts ?? 8)) { this.journal.markConflict(id, "retry limit exceeded"); conflicts++; continue; }
        this.journal.markInFlight(id);
        try {
          const headers=await this.session();
          const response = await fetch(new URL("/api/v1/pos/offline/sales", this.config.apiBaseUrl), {
            signal: AbortSignal.timeout(10_000), method: "POST",
            headers: { "content-type": "application/json", "x-csrf-token": headers.csrfToken, ...(headers.cookie ? { cookie: headers.cookie } : {}), ...(this.config.origin ? { origin: this.config.origin } : {}) },
            body: payload,
          });
          const body = await response.json().catch(() => null) as { syncState?: string; id?: string; offlineSaleId?: string; code?:string } | null;
          if (!response.ok) {
            if(response.status===409){
              const reported=await this.reportConflict(row,payload,payloadHash,attempts+1,body).catch(()=>false);
              if(reported)this.journal.markConflict(id,"central 409");else this.journal.retry(id,"conflict report unavailable",2000);
            } else if (response.status >= 500 || response.status === 408 || response.status === 429) this.journal.retry(id, `central ${response.status}`);
            else this.journal.markConflict(id, `central ${response.status}`);
            conflicts++; continue;
          }
          if (!body || body.syncState !== "SYNCED" || body.id !== id || body.offlineSaleId !== id) { this.journal.markConflict(id, "unverified central acknowledgement"); conflicts++; continue; }
          this.journal.markSynced(id); synced++;
          if(retryAuthorized.has(id))try{await this.acknowledge(id);}catch{/* The local acknowledgement queue retries without reposting the financial transaction. */}
        } catch (error) { this.journal.retry(id, retryErrorCode(error), this.config.retryBaseMs); conflicts++; }
      }
      return { synced, conflicts };
    } finally { this.running = false; }
  }
}
