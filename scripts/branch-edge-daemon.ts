import { createServer } from "node:http";
import { OfflineJournal } from "../apps/api/src/sync/offline-journal.js";
import { EdgeSyncWorker } from "../apps/api/src/sync/edge-worker.js";
import { EdgeRefreshService } from "../apps/api/src/sync/edge-refresh.js";
const dbPath = process.env.EDGE_DB_PATH;
const apiUrl = process.env.EDGE_API_URL;
const localToken = process.env.EDGE_LOCAL_TOKEN;
if (!dbPath || !apiUrl || !/^https:\/\//.test(apiUrl) || !localToken || localToken.length < 32) throw new Error("EDGE_DB_PATH, HTTPS EDGE_API_URL and EDGE_LOCAL_TOKEN are required");
const journal = new OfflineJournal(dbPath);
// A replacement daemon owns this journal exclusively; any in-flight rows left
// by the previous process have no live sender and can be retried safely.
const recoveredInFlight = journal.recoverInFlight(0);
if (process.env.EDGE_TRUSTED_KEY_ID && process.env.EDGE_PUBLIC_KEY) journal.provisionTrustedKey(process.env.EDGE_TRUSTED_KEY_ID, process.env.EDGE_PUBLIC_KEY);
const worker = new EdgeSyncWorker(journal, { apiBaseUrl: apiUrl, cookie: process.env.EDGE_SESSION_COOKIE, origin: process.env.EDGE_ORIGIN, maxAttempts: process.env.NODE_ENV === "test" && process.env.EDGE_MAX_ATTEMPTS ? Number(process.env.EDGE_MAX_ATTEMPTS) : undefined, retryBaseMs: process.env.NODE_ENV === "test" && process.env.EDGE_RETRY_BASE_MS ? Number(process.env.EDGE_RETRY_BASE_MS) : undefined });
const refresh = process.env.EDGE_ORGANIZATION_ID && process.env.EDGE_BRANCH_ID && process.env.EDGE_TERMINAL_ID && process.env.EDGE_CASHIER_ID && process.env.EDGE_SESSION_COOKIE && process.env.EDGE_ORIGIN && process.env.EDGE_PUBLIC_KEY ? new EdgeRefreshService(journal, { apiBaseUrl: apiUrl, organizationId: process.env.EDGE_ORGANIZATION_ID, branchId: process.env.EDGE_BRANCH_ID, terminalId: process.env.EDGE_TERMINAL_ID, cashierId: process.env.EDGE_CASHIER_ID, cookie: process.env.EDGE_SESSION_COOKIE, origin: process.env.EDGE_ORIGIN, csrfToken: process.env.EDGE_CSRF_TOKEN, publicKey: process.env.EDGE_PUBLIC_KEY }) : undefined;
if (refresh) { void refresh.refresh(); refresh.start(); }
let running = true, last: { synced: number; conflicts: number } = { synced: 0, conflicts: 0 };
const interval = setInterval(() => { if (running) void worker.runOnce().then((result) => { last = result; }).catch(() => undefined); }, Number(process.env.EDGE_SYNC_INTERVAL_MS ?? 5000));
// Conflict retry is an operator action guarded by the per-installation local
// bearer secret; journal-level signature/scope/expiry and integrity checks still apply.
const server = createServer(async (req, res) => {
  const reply = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
  if (req.url === "/health") return reply(200, { status: running ? "ok" : "stopping", instanceId: process.env.EDGE_INSTANCE_ID ?? null, processId: process.pid, last, recoveredInFlight, refresh: refresh?.status() ?? null });
  const supplied = (req.headers.authorization ?? "").replace(/^Bearer /, "");
  if (supplied !== localToken) return reply(401, { error: "unauthorized" });
  let raw = ""; for await (const chunk of req) raw += chunk.toString();
  try {
    const body = JSON.parse(raw || "{}"), conflict = req.url?.match(/^\/offline\/conflicts\/([0-9a-f-]{36})\/resolve$/i);
    if (conflict && req.method === "POST") return reply(200, journal.resolveConflict(conflict[1], String(body.reason ?? "")));
    if (req.url === "/trust-key" && req.method === "POST") { journal.provisionTrustedKey(body.keyId, body.publicKey); return reply(200, { trusted: true, keyId: body.keyId }); }
    if (req.url === "/cache" && req.method === "POST") { journal.cacheAuthorization(body.authorization, body.publicKey, body.organizationId, body.branchId, body.terminalId, body.cashierId); journal.cacheSnapshot(body.snapshot, body.publicKey, body.organizationId, body.branchId); return reply(200, { cached: true }); }
    if (req.url === "/offline/sale" && req.method === "POST") return reply(201, journal.recordCashSale(body));
    return reply(404, { error: "not_found" });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "OFFLINE_REQUEST_INVALID";
    return reply(400, { code, error: error instanceof Error ? error.message : "invalid request" });
  }
});
server.listen(Number(process.env.EDGE_HEALTH_PORT ?? 4320), "127.0.0.1");
const shutdown = () => { if (!running) return; running = false; clearInterval(interval); refresh?.stop(); worker.stop(); server.close(); journal.close(); };
process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
console.log("Branch-edge daemon started; credentials are not logged");
