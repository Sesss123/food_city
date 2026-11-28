import { OfflineJournal } from "./offline-journal.js";

export type EdgeRefreshConfig = { apiBaseUrl: string; branchId: string; terminalId: string; cashierId: string; organizationId: string; cookie: string; origin: string; csrfToken?: string; publicKey: string; intervalMs?: number };
/** Online-only refresh orchestration. It never manufactures authorization and fails closed on errors. */
export class EdgeRefreshService {
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastSuccess: string | null = null;
  private lastError: string | null = null;
  constructor(private readonly journal: OfflineJournal, private readonly config: EdgeRefreshConfig) {}
  status() { return { lastSuccess: this.lastSuccess, lastError: this.lastError }; }
  async refresh() {
    try {
      const headers = { cookie: this.config.cookie, origin: this.config.origin, ...(this.config.csrfToken ? { "x-csrf-token": this.config.csrfToken } : {}) };
      const authorization = await fetch(new URL("/api/v1/sync/offline/authorization", this.config.apiBaseUrl), { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ branchId: this.config.branchId, terminalId: this.config.terminalId, cashierId: this.config.cashierId }) });
      if (!authorization.ok) throw new Error(`authorization refresh ${authorization.status}`);
      const auth = await authorization.json() as { authorization: string; publicKey: string };
      const snapshot = await fetch(new URL(`/api/v1/sync/offline/snapshot/${this.config.branchId}`, this.config.apiBaseUrl), { headers });
      if (!snapshot.ok) throw new Error(`snapshot refresh ${snapshot.status}`);
      const snap = await snapshot.json() as { snapshot: string; publicKey: string };
      this.journal.cacheAuthorization(auth.authorization, this.config.publicKey, this.config.organizationId, this.config.branchId, this.config.terminalId, this.config.cashierId);
      this.journal.cacheSnapshot(snap.snapshot, this.config.publicKey, this.config.organizationId, this.config.branchId);
      this.lastSuccess = new Date().toISOString(); this.lastError = null; return { refreshed: true, at: this.lastSuccess };
    } catch (error) { this.lastError = error instanceof Error ? error.message : "refresh failed"; return { refreshed: false, error: this.lastError }; }
  }
  start() { if (!this.timer) this.timer = setInterval(() => void this.refresh(), this.config.intervalMs ?? 60000); }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}
