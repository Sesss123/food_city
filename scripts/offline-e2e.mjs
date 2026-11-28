import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID, generateKeyPairSync, createHash, createHmac, sign, verify } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { createServer as netServer } from "node:net";
import { createServer as tlsServer, request as tlsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { createAuthClient } from "./lib/e2e-auth-client.mjs";
import { startServices, cleanupServices, migrateDatabase, runCommand, startApiProcess, stopOwnedProcess, waitForReady } from "./lib/native-test-lifecycle.mjs";

const root = fileURLToPath(new URL("..", import.meta.url)), require = createRequire(join(root, "apps/api/package.json"));
const { Client } = require("pg");
const temp = mkdtempSync(join(tmpdir(), "retail-offline-e2e-")), secret = () => randomBytes(32).toString("hex");
const signing = generateKeyPairSync("ed25519"), publicKey = signing.publicKey.export({ type: "spki", format: "pem" }).toString();
const env = { NODE_ENV: "test", MFA_ENABLED: "true", POSTGRES_USER: "retail_test", POSTGRES_DB: "retail_test", POSTGRES_PASSWORD: secret(), REDIS_PASSWORD: secret(), POSTGRES_PORT: "0", REDIS_PORT: "0", IDENTITY_CSRF_KEY: secret(), IDENTITY_MFA_KEY: secret(), IDENTITY_AUDIT_KEY: secret(), OFFLINE_MAX_DURATION_SECONDS: "900", OFFLINE_SIGNING_KEY_ID: "offline-e2e", OFFLINE_SIGNING_PRIVATE_KEY: signing.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), OFFLINE_SIGNING_PUBLIC_KEY: publicKey, BOOTSTRAP_ORG_CODE: `p0-03a-${secret().slice(0, 10)}`, BOOTSTRAP_ORG_NAME: "Offline acceptance", BOOTSTRAP_OWNER_EMAIL: "owner@offline.test", BOOTSTRAP_OWNER_PASSWORD: `Owner_${secret()}`, BOOTSTRAP_SECOND_OWNER_EMAIL: "owner2@offline.test", BOOTSTRAP_SECOND_OWNER_PASSWORD: `Owner2_${secret()}` };
const envFile = join(temp, "compose.env");
writeFileSync(envFile, Object.entries(env).filter(([key]) => /^(POSTGRES|REDIS)_/.test(key)).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
const compose = ["--env-file", envFile, "-f", "infrastructure/compose.yaml", "-p", `retail-offline-${randomUUID().slice(0, 8)}`];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = async () => { const server = netServer(); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port; };
const composeService = (...args) => execFileSync("docker", ["compose", ...compose, ...args], { cwd: root, env: { ...process.env, ...env }, stdio: "inherit" });
function totp(value, counter = Math.floor(Date.now() / 30000)) {
  let bits = 0, n = 0; const bytes = [];
  for (const c of value.replaceAll("=", "")) { n = (n << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c); bits += 5; if (bits >= 8) { bytes.push((n >>> (bits - 8)) & 255); bits -= 8; } }
  const buffer = Buffer.alloc(8); buffer.writeBigUInt64BE(BigInt(counter)); const hash = createHmac("sha1", Buffer.from(bytes)).update(buffer).digest();
  return String((hash.readUInt32BE(hash.at(-1) & 15) & 0x7fffffff) % 1000000).padStart(6, "0");
}
function checkSignature(token) {
  const envelope = JSON.parse(Buffer.from(token, "base64url").toString()); assert.equal(envelope.keyId, env.OFFLINE_SIGNING_KEY_ID);
  assert.ok(verify(null, Buffer.from(`${envelope.keyId}.${Buffer.from(JSON.stringify(envelope.payload)).toString("base64url")}`), publicKey, Buffer.from(envelope.signature, "base64url")));
}
function signedEnvelope(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url"), body = `${env.OFFLINE_SIGNING_KEY_ID}.${encoded}`;
  const signature = sign(null, Buffer.from(body), signing.privateKey).toString("base64url");
  return Buffer.from(JSON.stringify({ keyId: env.OFFLINE_SIGNING_KEY_ID, algorithm: "Ed25519", payload, signature })).toString("base64url");
}
let api, edge, edge2, proxy, db;
try {
  // Reserve stable, per-run host ports before Compose creates the containers.
  // Port 0 lets Docker Desktop choose a different host port after a restart,
  // which would hide whether the API client can recover on its configured URL.
  env.POSTGRES_PORT = String(await freePort());
  do { env.REDIS_PORT = String(await freePort()); } while (env.REDIS_PORT === env.POSTGRES_PORT);
  writeFileSync(envFile, Object.entries(env).filter(([key]) => /^(POSTGRES|REDIS)_/.test(key)).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
  const ports = startServices(compose, env, root);
  env.DATABASE_URL = `postgresql://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${ports.postgres}/${env.POSTGRES_DB}`;
  env.REDIS_URL = `redis://:${env.REDIS_PASSWORD}@127.0.0.1:${ports.redis}`;
  migrateDatabase(env, root); runCommand("pnpm", ["security:bootstrap"], env, root);
  const fixturePath = join(temp, "fixture.json");
  runCommand("pnpm", ["--filter", "@retail/api", "exec", "tsx", "src/identity/native-provision.ts"], { ...env, NATIVE_FIXTURE_FILE: fixturePath }, root);
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")); env.PORT = String(await freePort());
  const origin = `http://127.0.0.1:${env.PORT}`; env.CORS_ORIGINS = origin; api = await startApiProcess(env, root);
  const login = async user => {
    const client = createAuthClient(origin, origin);
    const auth = await client.authenticate({ organization: env.BOOTSTRAP_ORG_CODE, email: user.email, password: user.password, secret: totp(user.secret), deviceName: "offline-acceptance" });
    await client.stepUp({ password: user.password, code: totp(user.secret, Math.floor(Date.now() / 30000) + 1) }); return { client, me: auth.me };
  };
  const ensureFreshStepUp = async (session, user) => {
    const current = await session.request("auth/me");
    if (!current.stepUpAt || Date.now() - Date.parse(current.stepUpAt) >= 150_000)
      await session.stepUp({ password: user.password, code: totp(user.secret, Math.floor(Date.now() / 30000) + 1) });
  };
  let { client, me } = await login(fixture.requester);
  const ownerClient = client;
  const { client: supervisor } = await login(fixture.approver);
  const { client: reviewer2 } = await login(fixture.reviewer2);
  const post = (path, body) => client.request(path, { method: "POST", body: JSON.stringify(body) });
  const branch = await post("security/branches", { code: "OFFLINE01", name: "Offline branch", timezone: "Asia/Colombo", active: true });
  const terminal = await post("security/terminals", { branchId: branch.id, code: "EDGE01" });
  const product = await post("pos/setup/products", { sku: `OFF-${randomUUID().slice(0, 8)}`, name: "Offline product", unit: "each", plu: null, categoryId: null, barcodes: ["OFFLINE-ACCEPTANCE"] });
  await post("pos/setup/prices", { branchId: branch.id, productId: product.id, price: "100.00", taxBps: 0, taxInclusive: false });
  await post(`pos/setup/branches/${branch.id}/catalog`, { productId: product.id, active: true });
  const supplier = await post("procurement/commands/supplier", { sourceEvent: randomUUID(), branchId: branch.id, code: "OFF-SUP", name: "Offline supplier", address: "Test", taxReference: "TEST", paymentDays: 30, active: true });
  const grn = await post("inventory/grns", { branchId: branch.id, supplierReference: supplier.id, sourceEvent: randomUUID(), lines: [{ productId: product.id, quantity: "5", unit: "each", unitCost: "50.00" }] });
  await supervisor.request(`inventory/grns/${grn.id}/approve`, { method: "POST", body: JSON.stringify({ sourceEvent: randomUUID() }) });
  const bin = await post("inventory/bins", { branchId: branch.id, code: "EDGE-BIN", name: "Edge bin", kind: "sellable", sourceEvent: randomUUID() });
  const details = await client.request(`inventory/grns/${grn.id}`);
  await post(`inventory/grns/${grn.id}/receive`, { sourceEvent: randomUUID(), items: [{ lineId: details.lines[0].id, quantity: "5", lotCode: "EDGE-LOT", expiresOn: null, binId: bin.id }] });
  const device = await post("security/devices", { name: "Offline enrolled terminal", branchId: branch.id, terminalId: terminal.id });
  const cashier = createAuthClient(origin, origin);
  const pairingCsrf = await cashier.request("auth/csrf");
  await cashier.request("auth/pair-device", { method: "POST", headers: { "x-csrf-token": pairingCsrf.csrfToken }, body: JSON.stringify({ credential: device.credential }) });
  const cashierAuth = await cashier.authenticate({ organization: env.BOOTSTRAP_ORG_CODE, email: fixture.cashier.email, password: fixture.cashier.password, secret: totp(fixture.cashier.secret), deviceName: "paired-offline-cashier" });
  await cashier.stepUp({ password: fixture.cashier.password, code: totp(fixture.cashier.secret, Math.floor(Date.now() / 30000) + 1) });
  client = cashier; me = cashierAuth.me;
  assert.equal(me.terminalId, terminal.id); assert.equal(me.branchId, branch.id);
  assert.ok(!me.permissions.includes("settings.manage"));
  console.log("OFFLINE_DEVICE_PAIRING_CASHIER_PASS");
  const shift = await post("pos/shifts", { terminalId: terminal.id, openingFloat: "100.00", idempotencyKey: randomUUID() });
  const authorization = await post("sync/offline/authorization", { branchId: branch.id, terminalId: terminal.id, cashierId: me.userId });
  const snapshot = await client.request(`sync/offline/snapshot/${branch.id}`); checkSignature(authorization.authorization); checkSignature(snapshot.snapshot);
  console.log("OFFLINE_ARTIFACT_SIGNATURES_PASS");
  const certificate = join(temp, "tls.crt"), key = join(temp, "tls.key");
  execFileSync(process.env.OPENSSL_PATH ?? (process.platform === "win32" ? "C:/Program Files/Git/usr/bin/openssl.exe" : "openssl"), ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", certificate, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  let connected = false, lostAck = true, lostAckCount = 0, crashAfterCommit = false, signalCrashCommitted;
  const crashCommitted = new Promise(resolve => { signalCrashCommitted = resolve; });
  proxy = tlsServer({ key: readFileSync(key), cert: readFileSync(certificate) }, async (request, response) => {
    if (!connected) { request.socket.destroy(); return; }
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const headers = { ...request.headers }; delete headers.host; delete headers["content-length"];
      const upstream = await fetch(new URL(request.url, origin), { method: request.method, headers, ...(request.method === "GET" ? {} : { body: Buffer.concat(chunks) }) });
      const body = Buffer.from(await upstream.arrayBuffer());
      if (request.url === "/api/v1/pos/offline/sales" && upstream.ok && lostAck) {
        // The real server has committed. Withhold the response until the worker's
        // production request timeout closes the connection, then let its retry recover.
        lostAck = false; lostAckCount++; return;
      }
      if (request.url === "/api/v1/pos/offline/sales" && upstream.ok && crashAfterCommit) {
        // The API transaction committed, but the daemon process is killed before
        // it can receive the acknowledgement. Leave the socket open until kill.
        crashAfterCommit = false; signalCrashCommitted();
        await new Promise(resolve => response.once("close", resolve)); return;
      }
      response.writeHead(upstream.status, { "content-type": "application/json", "set-cookie": upstream.headers.getSetCookie() }); response.end(body);
    } catch { response.writeHead(502); response.end(); }
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  const centralUrl = `https://127.0.0.1:${proxy.address().port}`, edgePort = await freePort(), sqlite = join(temp, "edge.sqlite"), localToken = secret();
  const startEdge = async () => {
    const instanceId = randomUUID();
    edge = spawn(process.execPath, [require.resolve("tsx/cli"), "scripts/branch-edge-daemon.ts"], { cwd: root, env: { ...process.env, NODE_ENV: "test", EDGE_INSTANCE_ID: instanceId, EDGE_DB_PATH: sqlite, EDGE_API_URL: centralUrl, EDGE_LOCAL_TOKEN: localToken, EDGE_HEALTH_PORT: String(edgePort), EDGE_SYNC_INTERVAL_MS: "500", EDGE_RETRY_BASE_MS: "100", EDGE_MAX_ATTEMPTS: "32", EDGE_SESSION_COOKIE: client.cookieHeader(), EDGE_ORIGIN: origin, NODE_EXTRA_CA_CERTS: certificate }, stdio: "inherit", windowsHide: true });
    await waitForReady(`http://127.0.0.1:${edgePort}/health`, 180);
    const health = await (await fetch(`http://127.0.0.1:${edgePort}/health`)).json();
    assert.equal(health.instanceId, instanceId, "edge health must belong to the daemon started by this runner");
    return health;
  };
  const local = async (path, body) => { const response = await fetch(`http://127.0.0.1:${edgePort}${path}`, { method: "POST", headers: { authorization: `Bearer ${localToken}`, "content-type": "application/json" }, body: JSON.stringify(body) }); const value = await response.json(); assert.ok(response.ok, JSON.stringify(value)); return value; };
  const localAttempt = async (path, body) => { const response = await fetch(`http://127.0.0.1:${edgePort}${path}`, { method: "POST", headers: { authorization: `Bearer ${localToken}`, "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  const readLocal = (sql, ...params) => { const reader = new DatabaseSync(sqlite, { readOnly: true }); try { return reader.prepare(sql).all(...params); } finally { reader.close(); } };
  await startEdge();
  await local("/trust-key", { keyId: env.OFFLINE_SIGNING_KEY_ID, publicKey });
  await local("/cache", { authorization: authorization.authorization, snapshot: snapshot.snapshot, publicKey, organizationId: me.organizationId, branchId: branch.id, terminalId: terminal.id, cashierId: me.userId });
  assert.equal(readLocal("SELECT * FROM edge_cache").length, 2);
  const expiredAuthorization = signedEnvelope({ kind:"offline-authorization", organizationId:me.organizationId, branchId:branch.id, terminalId:terminal.id, cashierId:me.userId, permissions:["pos.sales.create"], issuedAt:new Date(Date.now()-60000).toISOString(), expiresAt:new Date(Date.now()-1000).toISOString(), nonce:randomUUID() });
  const expiredAttempt=await localAttempt("/offline/sale",{saleId:randomUUID(),sequence:99,organizationId:me.organizationId,branchId:branch.id,terminalId:terminal.id,cashierId:me.userId,shiftId:shift.id,authorization:expiredAuthorization,snapshot:snapshot.snapshot,publicKey,lines:[{productId:product.id,quantity:"1"}],cashAmount:"100.00"});
  assert.equal(expiredAttempt.status,400);assert.equal(expiredAttempt.body.code,"OFFLINE_AUTHORIZATION_EXPIRED");assert.match(String(expiredAttempt.body.error),/expired/i);assert.equal(readLocal("SELECT count(*) AS n FROM offline_sales")[0].n,0);
  console.log("OFFLINE_EXPIRED_AUTHORIZATION_REJECTED_PASS",expiredAttempt.status);
  await assert.rejects(new Promise((resolve, reject) => { const request = tlsRequest(`${centralUrl}/api/v1/health/live`, { ca: readFileSync(certificate) }, resolve); request.on("error", reject); request.end(); }));
  const saleId = randomUUID();
  await local("/offline/sale", { saleId, sequence: 1, organizationId: me.organizationId, branchId: branch.id, terminalId: terminal.id, cashierId: me.userId, shiftId: shift.id, authorization: authorization.authorization, snapshot: snapshot.snapshot, publicKey, lines: [{ productId: product.id, quantity: "1" }], cashAmount: "100.00" });
  assert.equal(readLocal("SELECT * FROM offline_sales").length, 1);
  db = new Client({ connectionString: env.DATABASE_URL }); await db.connect();
  assert.equal((await db.query("SELECT count(*)::int AS n FROM retail.sales WHERE id=$1", [saleId])).rows[0].n, 0);
  stopOwnedProcess(edge); edge = undefined; assert.equal(readLocal("SELECT * FROM offline_sales").length, 1);
  await startEdge(); assert.equal(readLocal("SELECT * FROM edge_cache").length, 2);
  await assert.rejects(new Promise((resolve, reject) => { const request = tlsRequest(`${centralUrl}/api/v1/health/live`, resolve); request.on("error", reject); request.end(); }), /self-signed|unable to verify/i);
  await assert.rejects(new Promise((resolve, reject) => { const request = tlsRequest(`${centralUrl}/api/v1/health/live`, { ca: readFileSync(certificate), servername: "wrong-device.test" }, resolve); request.on("error", reject); request.end(); }), /altname|hostname|certificate.*name/i);
  console.log("OFFLINE_STRICT_TLS_NEGATIVE_PASS");
  // Simulate the cache/auth dependency disappearing during a real sync. The
  // journal must retain the transaction and retry after Redis recovers.
  composeService("stop", "redis");
  let redisUnavailable = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    const response = await fetch(`${origin}/api/v1/health/ready`).catch(() => null);
    if (response?.status === 503) {
      const body = await response.json().catch(() => null), dependencies = body?.message?.dependencies ?? body?.dependencies;
      if (dependencies?.postgres === true && dependencies?.redis === false) { redisUnavailable = true; break; }
    }
    await pause(250);
  }
  assert.ok(redisUnavailable, "readiness must visibly report PostgreSQL ready and Redis unavailable");
  connected = true;
  let redisFailure;
  for (let attempt = 0; attempt < 60; attempt++) { const [row] = readLocal("SELECT state,attempts,last_error FROM edge_outbox"); if (row.state === "PENDING" && row.attempts > 0 && row.last_error) { redisFailure = row; break; } if (row.state === "CONFLICT" || row.state === "SYNCED") break; await pause(250); }
  assert.ok(redisFailure, "sync must leave a retryable local outbox record when Redis-backed session services are unavailable");
  assert.equal(redisFailure.last_error, "EDGE_SYNC_TRANSPORT_UNAVAILABLE", "transport failures must persist a deterministic, sanitized retry code");
  const outageEffects = (await db.query("SELECT (SELECT count(*)::int FROM retail.sales WHERE id=$1) AS sales,(SELECT count(*)::int FROM retail.tenders WHERE sale_id=$1) AS payments,(SELECT count(*)::int FROM retail.stock_movements WHERE reference_id=$1 AND kind='sale') AS deductions", [saleId])).rows[0];
  assert.deepEqual(outageEffects, { sales: 0, payments: 0, deductions: 0 });
  composeService("start", "redis");
  const redisPortOutput = execFileSync("docker", ["compose", ...compose, "port", "redis", "6379"], { cwd: root, env: { ...process.env, ...env }, encoding: "utf8" }).trim();
  const redisPortMatch = redisPortOutput.match(/:(\d+)$/); assert.ok(redisPortMatch, "the owned Redis container must expose its current host port");
  const originalRedisPort = new URL(env.REDIS_URL).port;
  assert.equal(redisPortMatch[1], originalRedisPort, "Redis must recover at its original stable endpoint; the API must not be restarted to mask endpoint churn");
  const apiPidBeforeRedisRestart = api.pid;
  const RedisProbe = require("ioredis"); let directRedisRestored = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    const probe = new RedisProbe(env.REDIS_URL, { lazyConnect: true, connectTimeout: 1000, maxRetriesPerRequest: 1, retryStrategy: () => null });
    probe.on("error", () => undefined);
    try { await probe.connect(); await probe.ping(); directRedisRestored = true; } catch { /* Keep probing only this run-owned service. */ } finally { probe.disconnect(); }
    if (directRedisRestored) break;
    await pause(250);
  }
  assert.ok(directRedisRestored, "the run-owned Redis service must accept a fresh authenticated client after restart");
  let redisRestored = false;
  let readinessDependencies;
  for (let attempt = 0; attempt < 80; attempt++) { const response = await fetch(`${origin}/api/v1/health/ready`).catch(() => null); if (response?.ok) { redisRestored = true; break; } readinessDependencies = await response?.json().catch(() => undefined); await pause(250); }
  assert.ok(redisRestored, `API Redis readiness must recover after service restart (last=${JSON.stringify(readinessDependencies)})`);
  assert.equal(api.exitCode, null, "the original API process must remain alive through the Redis outage");
  assert.equal(api.pid, apiPidBeforeRedisRestart, "Redis recovery must not be achieved by restarting the API");
  for (let attempt = 0; attempt < 90; attempt++) { const [row] = readLocal("SELECT state,last_error FROM edge_outbox"); if (row.state === "SYNCED") break; if (row.state === "CONFLICT") throw new Error(`Offline conflict: ${row.last_error}`); await pause(500); }
  const [outbox] = readLocal("SELECT state,attempts FROM edge_outbox"); assert.equal(outbox.state, "SYNCED"); assert.ok(outbox.attempts >= 2); assert.equal(lostAckCount, 1);
  const [saved] = readLocal("SELECT payload,state FROM offline_sales WHERE id=?", saleId); assert.equal(saved.state, "SYNCED"); const replay = await post("pos/offline/sales", JSON.parse(saved.payload)); assert.equal(replay.id, saleId);
  await assert.rejects(post("pos/offline/sales", { ...JSON.parse(saved.payload), cashAmount: "200.00" }), /409/);
  const result = (await db.query("SELECT (SELECT count(*)::int FROM retail.sales WHERE id=$1) AS sales,(SELECT count(*)::int FROM retail.tenders WHERE sale_id=$1) AS payments,(SELECT quantity::text FROM retail.stock WHERE branch_id=$2 AND product_id=$3) AS stock,(SELECT count(*)::int FROM retail.stock_movements WHERE reference_id=$1 AND kind='sale') AS deductions", [saleId, branch.id, product.id])).rows[0];
  assert.deepEqual(result, { sales: 1, payments: 1, stock: "4.000", deductions: 1 });
  const reconciliation = await client.request(`pos/shifts/${shift.id}/reconciliation`); assert.equal(reconciliation.expectedCash, "200.0000");
  console.log("OFFLINE_REDIS_OUTAGE_RECOVERY_PASS", JSON.stringify({ readinessDuringSync: { postgres: true, redis: false }, retainedAfterFailure: redisFailure, postingsDuringOutage: outageEffects, syncedAfterRecovery: outbox.state === "SYNCED", restored: redisRestored, ...result }));
  console.log("OFFLINE_POSTGRES_SQLITE_PASS", JSON.stringify({ ...result, outbox: outbox.state, attempts: outbox.attempts, lostAckCount, expectedCash: reconciliation.expectedCash }));
  // Inject byte-level journal tampering while disconnected. The SHA-256
  // mismatch must quarantine the unchanged transaction identity and retain
  // the evidence locally without contacting or posting to the central API.
  const tamperedSaleId = randomUUID(); connected = false;
  await local("/offline/sale", { saleId: tamperedSaleId, sequence: 4, organizationId: me.organizationId, branchId: branch.id, terminalId: terminal.id, cashierId: me.userId, shiftId: shift.id, authorization: authorization.authorization, snapshot: snapshot.snapshot, publicKey, lines: [{ productId: product.id, quantity: "1" }], cashAmount: "100.00" });
  let disconnectedAttempt;
  for (let attempt = 0; attempt < 40; attempt++) { disconnectedAttempt = readLocal("SELECT o.state,o.attempts FROM edge_outbox o WHERE o.sale_id=?", tamperedSaleId)[0]; if (disconnectedAttempt?.state === "PENDING" && disconnectedAttempt.attempts > 0) break; await pause(100); }
  assert.ok(disconnectedAttempt?.state === "PENDING" && disconnectedAttempt.attempts > 0, "offline transport must fail and leave a durable retry before the payload tamper is injected");
  const originalJournal = readLocal("SELECT payload_hash FROM offline_sales WHERE id=?", tamperedSaleId)[0];
  const alteredPayload = JSON.parse(readLocal("SELECT payload FROM offline_sales WHERE id=?", tamperedSaleId)[0].payload); alteredPayload.cashAmount = "999.99";
  const alteredText = JSON.stringify(alteredPayload), journalWriter = new DatabaseSync(sqlite);
  try { journalWriter.prepare("UPDATE offline_sales SET payload=? WHERE id=?").run(alteredText, tamperedSaleId); } finally { journalWriter.close(); }
  connected = true; let tamperDetected;
  for (let attempt = 0; attempt < 60; attempt++) { tamperDetected = readLocal("SELECT s.payload,s.payload_hash,s.state,o.state AS outbox_state,o.last_error FROM offline_sales s JOIN edge_outbox o ON o.sale_id=s.id WHERE s.id=?", tamperedSaleId)[0]; if (tamperDetected?.outbox_state === "CONFLICT") break; await pause(250); }
  assert.equal(tamperDetected.outbox_state, "CONFLICT"); assert.equal(tamperDetected.last_error, "offline payload integrity mismatch");
  assert.equal(tamperDetected.payload, alteredText, "tampered bytes are retained for incident review, not silently rewritten or deleted"); assert.equal(tamperDetected.payload_hash, originalJournal.payload_hash);
  assert.notEqual(createHash("sha256").update(tamperDetected.payload).digest("hex"), tamperDetected.payload_hash);
  assert.deepEqual((await db.query("SELECT (SELECT count(*)::int FROM retail.sales WHERE id=$1) AS sales,(SELECT count(*)::int FROM retail.tenders WHERE sale_id=$1) AS payments,(SELECT count(*)::int FROM retail.stock_movements WHERE reference_id=$1 AND kind='sale') AS deductions,(SELECT quantity::text FROM retail.stock WHERE branch_id=$2 AND product_id=$3) AS stock", [tamperedSaleId, branch.id, product.id])).rows[0], { sales: 0, payments: 0, deductions: 0, stock: "4.000" });
  console.log("OFFLINE_PAYLOAD_SHA256_TAMPER_REJECTED_PASS", JSON.stringify({ state: tamperDetected.outbox_state, errorCode: tamperDetected.last_error, originalHashPreserved: true, payloadRetained: true }));
  // Inject a deferred PostgreSQL commit failure after the sale, tender, and
  // inventory writes have run. The transaction must roll all financial effects
  // back atomically; this test-only trigger is scoped to one disposable sale.
  const rollbackSaleId=randomUUID(),rollbackPayload=JSON.parse(saved.payload);rollbackPayload.saleId=rollbackSaleId;rollbackPayload.idempotencyKey=rollbackSaleId;
  await db.query(`CREATE OR REPLACE FUNCTION public.offline_acceptance_fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.sale_id='${rollbackSaleId}'::uuid THEN RAISE EXCEPTION 'injected offline commit failure'; END IF; RETURN NEW; END $$`);
  await db.query("CREATE CONSTRAINT TRIGGER offline_acceptance_fail_commit AFTER INSERT ON retail.tenders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.offline_acceptance_fail_commit()");
  try {
    const failedCommitCsrf=await client.request("auth/csrf"),failedCommit=await fetch(`${origin}/api/v1/pos/offline/sales`,{method:"POST",headers:{origin,cookie:client.cookieHeader(),"content-type":"application/json","x-csrf-token":failedCommitCsrf.csrfToken},body:JSON.stringify(rollbackPayload)});
    assert.equal(failedCommit.status,500,"injected PostgreSQL deferred commit failure reaches the caller as a failed sync");
    const rollbackEffects=(await db.query("SELECT (SELECT count(*)::int FROM retail.sales WHERE id=$1) AS sales,(SELECT count(*)::int FROM retail.tenders WHERE sale_id=$1) AS payments,(SELECT count(*)::int FROM retail.stock_movements WHERE reference_id=$1 AND kind='sale') AS deductions,(SELECT quantity::text FROM retail.stock WHERE branch_id=$2 AND product_id=$3) AS stock",[rollbackSaleId,branch.id,product.id])).rows[0];
    assert.deepEqual(rollbackEffects,{sales:0,payments:0,deductions:0,stock:"4.000"},"commit failure must roll back sale, payment and stock atomically");
    console.log("OFFLINE_POSTGRES_COMMIT_ROLLBACK_PASS",JSON.stringify({status:failedCommit.status,...rollbackEffects}));
  } finally { await db.query("DROP TRIGGER IF EXISTS offline_acceptance_fail_commit ON retail.tenders");await db.query("DROP FUNCTION IF EXISTS public.offline_acceptance_fail_commit()"); }
  // Kill the actual daemon while the authenticated HTTP sync is awaiting an ACK
  // after central commit, then prove startup recovers and replays idempotently.
  const crashSaleId = randomUUID();
  await local("/offline/sale", { saleId: crashSaleId, sequence: 2, organizationId: me.organizationId, branchId: branch.id, terminalId: terminal.id, cashierId: me.userId, shiftId: shift.id, authorization: authorization.authorization, snapshot: snapshot.snapshot, publicKey, lines: [{ productId: product.id, quantity: "1" }], cashAmount: "100.00" });
  crashAfterCommit = true;
  await Promise.race([crashCommitted, pause(30000).then(() => { throw new Error("Timed out waiting for central commit before edge crash"); })]);
  const inFlight = readLocal("SELECT state,attempts FROM edge_outbox WHERE sale_id=?", crashSaleId)[0];
  assert.equal(inFlight.state, "IN_FLIGHT");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM retail.sales WHERE id=$1", [crashSaleId])).rows[0].n, 1);
  stopOwnedProcess(edge); edge = undefined;
  const restartHealth = await startEdge();
  assert.equal(restartHealth.recoveredInFlight, 1, `replacement daemon must recover the abandoned in-flight sale: ${JSON.stringify({ health: restartHealth, outbox: readLocal("SELECT state,attempts,next_attempt_at FROM edge_outbox WHERE sale_id=?", crashSaleId)[0] })}`);
  let crashOutbox;
  for (let attempt = 0; attempt < 90; attempt++) { crashOutbox = readLocal("SELECT state,attempts FROM edge_outbox WHERE sale_id=?", crashSaleId)[0]; if (crashOutbox?.state === "SYNCED") break; if (crashOutbox?.state === "CONFLICT") throw new Error("Crash-recovered sale conflicted"); await pause(500); }
  assert.equal(crashOutbox.state, "SYNCED"); assert.ok(crashOutbox.attempts >= 2);
  const crashEffects = (await db.query("SELECT (SELECT count(*)::int FROM retail.sales WHERE id=$1) AS sales,(SELECT count(*)::int FROM retail.tenders WHERE sale_id=$1) AS payments,(SELECT count(*)::int FROM retail.stock_movements WHERE reference_id=$1 AND kind='sale') AS deductions,(SELECT quantity::text FROM retail.stock WHERE branch_id=$2 AND product_id=$3) AS stock", [crashSaleId, branch.id, product.id])).rows[0];
  assert.deepEqual(crashEffects, { sales: 1, payments: 1, deductions: 1, stock: "3.000" });
  assert.equal(readLocal("SELECT state FROM offline_sales WHERE id=?", crashSaleId)[0].state, "SYNCED");
  assert.equal((await client.request(`pos/shifts/${shift.id}/reconciliation`)).expectedCash, "300.0000");
  console.log("OFFLINE_CRASH_DURING_SYNC_RECOVERY_PASS", JSON.stringify({ recoveredInFlight: restartHealth.recoveredInFlight, ...crashEffects, attempts: crashOutbox.attempts, outbox: crashOutbox.state, expectedCash: "300.0000" }));
  // A stale signed catalog may allow local capture, but the connected server is
  // the authority for stock. Preserve the conflicting sale for operator review
  // and prove it creates no central financial or inventory effects.
  const stockConflictSale=randomUUID();
  await local("/offline/sale",{saleId:stockConflictSale,sequence:3,organizationId:me.organizationId,branchId:branch.id,terminalId:terminal.id,cashierId:me.userId,shiftId:shift.id,authorization:authorization.authorization,snapshot:snapshot.snapshot,publicKey,lines:[{productId:product.id,quantity:"5"}],cashAmount:"500.00"});
  let stockConflict;
  for(let attempt=0;attempt<60;attempt++){const row=readLocal("SELECT state,last_error FROM edge_outbox WHERE sale_id=?",stockConflictSale)[0];if(row?.state==="CONFLICT"){stockConflict=row;break;}if(row?.state==="SYNCED")throw new Error("Overselling offline sale unexpectedly synchronized");await pause(500);}
  assert.ok(stockConflict,"Oversell must be retained as a local conflict");
  const stockConflictEffects=(await db.query("SELECT (SELECT count(*)::int FROM retail.sales WHERE id=$1) AS sales,(SELECT count(*)::int FROM retail.tenders WHERE sale_id=$1) AS payments,(SELECT quantity::text FROM retail.stock WHERE branch_id=$2 AND product_id=$3) AS stock",[stockConflictSale,branch.id,product.id])).rows[0];
  assert.deepEqual(stockConflictEffects,{sales:0,payments:0,stock:"3.000"});
  console.log("OFFLINE_INSUFFICIENT_STOCK_CONFLICT_PASS",JSON.stringify({state:"CONFLICT",error:stockConflict.last_error,...stockConflictEffects}));
  // Resolve only after the central stock conflict has been reconciled through
  // the authorized GRN workflow. The local operator action rechecks signatures,
  // expiry, scope, payload integrity and records a durable resolution reason.
  await ensureFreshStepUp(ownerClient,fixture.requester);await ensureFreshStepUp(supervisor,fixture.approver);
  const restock=await ownerClient.request("inventory/grns",{method:"POST",body:JSON.stringify({branchId:branch.id,supplierReference:supplier.id+"-CONFLICT-REMEDIATION",sourceEvent:randomUUID(),lines:[{productId:product.id,quantity:"5",unit:"each",unitCost:"50.00"}]})});
  await supervisor.request(`inventory/grns/${restock.id}/approve`,{method:"POST",body:JSON.stringify({sourceEvent:randomUUID()})});
  const restockDetails=await ownerClient.request(`inventory/grns/${restock.id}`);
  await ownerClient.request(`inventory/grns/${restock.id}/receive`,{method:"POST",body:JSON.stringify({sourceEvent:randomUUID(),items:[{lineId:restockDetails.lines[0].id,quantity:"5",lotCode:"EDGE-CONFLICT-RESTOCK",expiresOn:null,binId:bin.id}]})});
  assert.equal((await db.query("SELECT quantity::text FROM retail.stock WHERE branch_id=$1 AND product_id=$2",[branch.id,product.id])).rows[0].quantity,"8.000");
  const availableAfterRestock=(await db.query("SELECT quantity::text FROM inventory.availability WHERE organization_id=$1 AND branch_id=$2 AND product_id=$3",[me.organizationId,branch.id,product.id])).rows[0]?.quantity;
  assert.equal(availableAfterRestock,"8.000","supervisor retry must be backed by sellable, unexpired stock");
  const conflictQueue=await supervisor.request(`sync/offline/conflicts?branchId=${branch.id}&status=OPEN`),listedConflict=conflictQueue.find(row=>row.sale_id===stockConflictSale);
  assert.ok(listedConflict,"authorized supervisor queue includes the branch stock conflict");assert.equal(listedConflict.error_code,"INVENTORY_STOCK_UNAVAILABLE");assert.ok(listedConflict.retry_attempts>=1);
  const conflictDetails=await supervisor.request(`sync/offline/conflicts/${stockConflictSale}`);assert.equal(conflictDetails.payloadIntegrityValid,true);assert.equal(conflictDetails.payload.saleId,stockConflictSale);assert.equal(conflictDetails.events.filter(event=>event.action==="REPORTED").length,1);
  const immutableRow=(await db.query("SELECT payload_text,payload_hash,sale_created_at FROM branch_sync.offline_conflicts WHERE sale_id=$1",[stockConflictSale])).rows[0];
  await assert.rejects(db.query("UPDATE branch_sync.offline_conflicts SET payload_text=payload_text||' ' WHERE sale_id=$1",[stockConflictSale]),/immutable/i,"original offline payload cannot be rewritten by runtime SQL");
  const retryAttempts=readLocal("SELECT attempts FROM edge_outbox WHERE sale_id=?",stockConflictSale)[0].attempts;
  const repeatedReportCsrf=await client.request("auth/csrf"),repeatedReport=await fetch(`${origin}/api/v1/sync/offline/conflicts`,{method:"POST",headers:{origin,cookie:client.cookieHeader(),"content-type":"application/json","x-csrf-token":repeatedReportCsrf.csrfToken},body:JSON.stringify({saleId:stockConflictSale,branchId:branch.id,terminalId:terminal.id,cashierId:me.userId,shiftId:shift.id,createdAt:new Date(immutableRow.sale_created_at).toISOString(),payload:immutableRow.payload_text,payloadHash:immutableRow.payload_hash,errorCode:"INVENTORY_STOCK_UNAVAILABLE",error:"Central stock was insufficient when the sale synchronized",attempts:retryAttempts})});
  assert.equal(repeatedReport.status,201,"identical conflict report replay is idempotently accepted");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM branch_sync.offline_conflict_events WHERE conflict_sale_id=$1 AND action='REPORTED'",[stockConflictSale])).rows[0].n,1,"replayed conflict report has one immutable report event");
  const invalidHashSale=randomUUID(),invalidPayload=JSON.stringify({saleId:invalidHashSale,idempotencyKey:invalidHashSale,terminalId:terminal.id,shiftId:shift.id,lines:[{productId:product.id,quantity:"1"}]}),badHashCsrf=await client.request("auth/csrf");
  const invalidHashResponse=await fetch(`${origin}/api/v1/sync/offline/conflicts`,{method:"POST",headers:{origin,cookie:client.cookieHeader(),"content-type":"application/json","x-csrf-token":badHashCsrf.csrfToken},body:JSON.stringify({saleId:invalidHashSale,branchId:branch.id,terminalId:terminal.id,cashierId:me.userId,shiftId:shift.id,createdAt:new Date().toISOString(),payload:invalidPayload,payloadHash:"0".repeat(64),errorCode:"INVENTORY_STOCK_UNAVAILABLE",error:"Invalid hash fault injection",attempts:1})});
  assert.equal(invalidHashResponse.status,409,"invalid reported payload hash is rejected");assert.equal((await db.query("SELECT count(*)::int AS n FROM branch_sync.offline_conflicts WHERE sale_id=$1",[invalidHashSale])).rows[0].n,0,"invalid hash creates no conflict row");
  const unauthorizedReplayCsrf=await client.request("auth/csrf"),unauthorizedReplayPayload=JSON.parse(readLocal("SELECT payload FROM offline_sales WHERE id=?",stockConflictSale)[0].payload);
  const unauthorizedReplay=await fetch(`${origin}/api/v1/pos/offline/sales`,{method:"POST",headers:{origin,cookie:client.cookieHeader(),"content-type":"application/json","x-csrf-token":unauthorizedReplayCsrf.csrfToken},body:JSON.stringify(unauthorizedReplayPayload)});
  assert.equal(unauthorizedReplay.status,409,"a reported conflict cannot be reposted before supervisor authorization");
  assert.deepEqual((await db.query("SELECT (SELECT count(*)::int FROM retail.sales WHERE id=$1) AS sales,(SELECT count(*)::int FROM retail.tenders WHERE sale_id=$1) AS payments,(SELECT count(*)::int FROM retail.stock_movements WHERE reference_id=$1 AND kind='sale') AS deductions,(SELECT quantity::text FROM retail.stock WHERE branch_id=$2 AND product_id=$3) AS stock",[stockConflictSale,branch.id,product.id])).rows[0],{sales:0,payments:0,deductions:0,stock:"8.000"},"unauthorized replay has no financial or inventory effects");
  const unauthorizedCsrf=await client.request("auth/csrf"),unauthorizedResolution=await fetch(`${origin}/api/v1/sync/offline/conflicts/${stockConflictSale}/decision`,{method:"POST",headers:{origin,cookie:client.cookieHeader(),"content-type":"application/json","x-csrf-token":unauthorizedCsrf.csrfToken},body:JSON.stringify({action:"RETRY",reason:"Unauthorized cashier attempted to resolve conflict"})});assert.equal(unauthorizedResolution.status,403,"cashier cannot resolve an offline conflict");
  await ensureFreshStepUp(supervisor,fixture.approver);
  // Hold edge connectivity down while the supervisor repeats the same
  // decision. The first action authorizes the exact immutable payload; the
  // repeated request must be idempotent and create no second audit transition.
  connected=false;
  const stockRetryReason="Approved replenishment verified; retry original sale",stockRetryPath=`sync/offline/conflicts/${stockConflictSale}/decision`,stockRetryBody=JSON.stringify({action:"RETRY",reason:stockRetryReason});
  const stockRetryFirst=await supervisor.request(stockRetryPath,{method:"POST",body:stockRetryBody});
  const stockRetryRepeated=await supervisor.request(stockRetryPath,{method:"POST",body:stockRetryBody});
  assert.equal(stockRetryFirst.status,"RETRY_REQUESTED");assert.equal(stockRetryRepeated.status,"RETRY_REQUESTED");assert.equal(stockRetryRepeated.idempotent,true);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM branch_sync.offline_conflict_events WHERE conflict_sale_id=$1 AND action='RETRY_REQUESTED'",[stockConflictSale])).rows[0].n,1,"repeated supervisor retry creates one transition event");
  connected=true;
  let conflictResolved=false,retryObserved=false;
  for(let attempt=0;attempt<90;attempt++){const row=readLocal("SELECT state,last_error FROM edge_outbox WHERE sale_id=?",stockConflictSale)[0];if(row?.state==="SYNCED"){conflictResolved=true;break;}if(row?.state==="PENDING"||row?.state==="IN_FLIGHT")retryObserved=true;if(row?.state==="CONFLICT"&&retryObserved)throw new Error(`Authorized retry returned to conflict: ${row.last_error}`);await pause(500);}
  assert.ok(conflictResolved,"Resolved offline sale must receive a verified central acknowledgement");
  const resolvedEffects=(await db.query("SELECT (SELECT count(*)::int FROM retail.sales WHERE id=$1) AS sales,(SELECT count(*)::int FROM retail.tenders WHERE sale_id=$1) AS payments,(SELECT count(*)::int FROM retail.stock_movements WHERE reference_id=$1 AND kind='sale') AS deductions,(SELECT quantity::text FROM retail.stock WHERE branch_id=$2 AND product_id=$3) AS stock",[stockConflictSale,branch.id,product.id])).rows[0];
  assert.deepEqual(resolvedEffects,{sales:1,payments:1,deductions:1,stock:"3.000"});
  assert.equal(readLocal("SELECT count(*) AS n FROM edge_conflict_events WHERE sale_id=?",stockConflictSale)[0].n,1);
  const centrallyResolved=await supervisor.request(`sync/offline/conflicts/${stockConflictSale}`);assert.equal(centrallyResolved.status,"RESOLVED");assert.ok(centrallyResolved.events.some(event=>event.action==="RETRY_REQUESTED"));assert.ok(centrallyResolved.events.some(event=>event.action==="RETRY_SUCCEEDED"));
  console.log("OFFLINE_CONFLICT_API_RESOLVE_RESYNC_PASS",JSON.stringify({...resolvedEffects,outbox:readLocal("SELECT state FROM edge_outbox WHERE sale_id=?",stockConflictSale)[0].state,unauthorizedStatus:unauthorizedResolution.status,integrity:centrallyResolved.payloadIntegrityValid,status:centrallyResolved.status}));
  // Two independent terminals go offline with the same last unit in their
  // signed snapshots. Reconnect both workers together: the database must allow
  // one sale and retain the other as a reviewable stock conflict.
  const competitionProduct=await ownerClient.request("pos/setup/products",{method:"POST",body:JSON.stringify({sku:`EDGE-RACE-${randomUUID().slice(0,8)}`,name:"Two-terminal stock race",unit:"each",plu:null,categoryId:null,barcodes:[`EDGE-RACE-${randomUUID().slice(0,8)}`]})});
  await ownerClient.request("pos/setup/prices",{method:"POST",body:JSON.stringify({branchId:branch.id,productId:competitionProduct.id,price:"100.00",taxBps:0,taxInclusive:false})});
  await ownerClient.request(`pos/setup/branches/${branch.id}/catalog`,{method:"POST",body:JSON.stringify({productId:competitionProduct.id,active:true})});
  const competitionGrn=await ownerClient.request("inventory/grns",{method:"POST",body:JSON.stringify({branchId:branch.id,supplierReference:`${supplier.id}-TERMINAL-RACE`,sourceEvent:randomUUID(),lines:[{productId:competitionProduct.id,quantity:"1",unit:"each",unitCost:"50.00"}]})});
  await supervisor.request(`inventory/grns/${competitionGrn.id}/approve`,{method:"POST",body:JSON.stringify({sourceEvent:randomUUID()})});
  const competitionDetails=await ownerClient.request(`inventory/grns/${competitionGrn.id}`);
  await ownerClient.request(`inventory/grns/${competitionGrn.id}/receive`,{method:"POST",body:JSON.stringify({sourceEvent:randomUUID(),items:[{lineId:competitionDetails.lines[0].id,quantity:"1",lotCode:"EDGE-RACE-LOT",expiresOn:null,binId:bin.id}]})});
  const terminal2=await ownerClient.request("security/terminals",{method:"POST",body:JSON.stringify({branchId:branch.id,code:`EDGE${randomUUID().slice(0,6).toUpperCase()}`})});
  const device2=await ownerClient.request("security/devices",{method:"POST",body:JSON.stringify({name:"Second offline terminal",branchId:branch.id,terminalId:terminal2.id})});
  const cashier2=createAuthClient(origin,origin),csrf2=await cashier2.request("auth/csrf");
  await cashier2.request("auth/pair-device",{method:"POST",headers:{"x-csrf-token":csrf2.csrfToken},body:JSON.stringify({credential:device2.credential})});
  const cashier2Auth=await cashier2.authenticate({organization:env.BOOTSTRAP_ORG_CODE,email:fixture.cashier2.email,password:fixture.cashier2.password,secret:totp(fixture.cashier2.secret),deviceName:"second-offline-terminal"});
  await cashier2.stepUp({password:fixture.cashier2.password,code:totp(fixture.cashier2.secret,Math.floor(Date.now()/30000)+1)});
  assert.equal(cashier2Auth.me.terminalId,terminal2.id);assert.equal(cashier2Auth.me.branchId,branch.id);
  await ensureFreshStepUp(client,fixture.cashier);
  const raceAuthorization1=await client.request("sync/offline/authorization",{method:"POST",body:JSON.stringify({branchId:branch.id,terminalId:terminal.id,cashierId:me.userId})});
  const raceSnapshot1=await client.request(`sync/offline/snapshot/${branch.id}`);checkSignature(raceAuthorization1.authorization);checkSignature(raceSnapshot1.snapshot);
  await local("/cache",{authorization:raceAuthorization1.authorization,snapshot:raceSnapshot1.snapshot,publicKey,organizationId:me.organizationId,branchId:branch.id,terminalId:terminal.id,cashierId:me.userId});
  const authorization2=await cashier2.request("sync/offline/authorization",{method:"POST",body:JSON.stringify({branchId:branch.id,terminalId:terminal2.id,cashierId:cashier2Auth.me.userId})});
  const snapshot2=await cashier2.request(`sync/offline/snapshot/${branch.id}`);checkSignature(authorization2.authorization);checkSignature(snapshot2.snapshot);
  const shift2=await cashier2.request("pos/shifts",{method:"POST",body:JSON.stringify({terminalId:terminal2.id,openingFloat:"0.00",idempotencyKey:randomUUID()})});
  const edgePort2=await freePort(),sqlite2=join(temp,"edge-second.sqlite"),localToken2=secret();
  edge2=spawn(process.execPath,[require.resolve("tsx/cli"),"scripts/branch-edge-daemon.ts"],{cwd:root,env:{...process.env,NODE_ENV:"test",EDGE_DB_PATH:sqlite2,EDGE_API_URL:centralUrl,EDGE_LOCAL_TOKEN:localToken2,EDGE_HEALTH_PORT:String(edgePort2),EDGE_SYNC_INTERVAL_MS:"500",EDGE_SESSION_COOKIE:cashier2.cookieHeader(),EDGE_ORIGIN:origin,NODE_EXTRA_CA_CERTS:certificate},stdio:"inherit",windowsHide:true});
  await waitForReady(`http://127.0.0.1:${edgePort2}/health`,180);
  const local2=async(path,body)=>{const response=await fetch(`http://127.0.0.1:${edgePort2}${path}`,{method:"POST",headers:{authorization:`Bearer ${localToken2}`,"content-type":"application/json"},body:JSON.stringify(body)});const value=await response.json();assert.ok(response.ok,JSON.stringify(value));return value;};
  const readLocal2=(sql,...params)=>{const reader=new DatabaseSync(sqlite2,{readOnly:true});try{return reader.prepare(sql).all(...params);}finally{reader.close();}};
  await local2("/trust-key",{keyId:env.OFFLINE_SIGNING_KEY_ID,publicKey});
  await local2("/cache",{authorization:authorization2.authorization,snapshot:snapshot2.snapshot,publicKey,organizationId:me.organizationId,branchId:branch.id,terminalId:terminal2.id,cashierId:cashier2Auth.me.userId});
  connected=false;
  const raceSale1=randomUUID(),raceSale2=randomUUID();
  await local("/offline/sale",{saleId:raceSale1,sequence:5,organizationId:me.organizationId,branchId:branch.id,terminalId:terminal.id,cashierId:me.userId,shiftId:shift.id,authorization:raceAuthorization1.authorization,snapshot:raceSnapshot1.snapshot,publicKey,lines:[{productId:competitionProduct.id,quantity:"1"}],cashAmount:"100.00"});
  await local2("/offline/sale",{saleId:raceSale2,sequence:1,organizationId:me.organizationId,branchId:branch.id,terminalId:terminal2.id,cashierId:cashier2Auth.me.userId,shiftId:shift2.id,authorization:authorization2.authorization,snapshot:snapshot2.snapshot,publicKey,lines:[{productId:competitionProduct.id,quantity:"1"}],cashAmount:"100.00"});
  assert.equal((await db.query("SELECT count(*)::int AS n FROM retail.sales WHERE id=ANY($1::uuid[])",[ [raceSale1,raceSale2] ])).rows[0].n,0);
  connected=true;
  let raceStates;
  for(let attempt=0;attempt<120;attempt++){raceStates=[readLocal("SELECT state,last_error FROM edge_outbox WHERE sale_id=?",raceSale1)[0],readLocal2("SELECT state,last_error FROM edge_outbox WHERE sale_id=?",raceSale2)[0]];if(raceStates.some(row=>row?.state==="SYNCED")&&raceStates.some(row=>row?.state==="CONFLICT"))break;await pause(500);}
  assert.equal(raceStates.filter(row=>row?.state==="SYNCED").length,1,`exactly one terminal sync succeeds: ${JSON.stringify(raceStates)}`);
  assert.equal(raceStates.filter(row=>row?.state==="CONFLICT").length,1,`the competing terminal is retained for reconciliation: ${JSON.stringify(raceStates)}`);
  const raceEffects=(await db.query("SELECT (SELECT count(*)::int FROM retail.sales WHERE id=ANY($1::uuid[])) AS sales,(SELECT count(*)::int FROM retail.tenders WHERE sale_id=ANY($1::uuid[])) AS payments,(SELECT count(*)::int FROM retail.stock_movements WHERE reference_id=ANY($1::uuid[]) AND kind='sale') AS deductions,(SELECT quantity::text FROM retail.stock WHERE branch_id=$2 AND product_id=$3) AS stock",[[raceSale1,raceSale2],branch.id,competitionProduct.id])).rows[0];
  assert.deepEqual(raceEffects,{sales:1,payments:1,deductions:1,stock:"0.000"});
  console.log("OFFLINE_MULTI_TERMINAL_STOCK_CONFLICT_PASS",JSON.stringify({saleIds:[raceSale1,raceSale2],states:raceStates.map(row=>row.state),...raceEffects}));
  // Replenish through the authorized GRN workflow, then explicitly resolve the
  // losing edge journal and prove exactly one additional central posting.
  await ensureFreshStepUp(ownerClient,fixture.requester);await ensureFreshStepUp(supervisor,fixture.approver);
  const raceRestock=await ownerClient.request("inventory/grns",{method:"POST",body:JSON.stringify({branchId:branch.id,supplierReference:`${supplier.id}-TERMINAL-RACE-RESTOCK`,sourceEvent:randomUUID(),lines:[{productId:competitionProduct.id,quantity:"1",unit:"each",unitCost:"50.00"}]})});
  await supervisor.request(`inventory/grns/${raceRestock.id}/approve`,{method:"POST",body:JSON.stringify({sourceEvent:randomUUID()})});
  const raceRestockDetails=await ownerClient.request(`inventory/grns/${raceRestock.id}`);
  await ownerClient.request(`inventory/grns/${raceRestock.id}/receive`,{method:"POST",body:JSON.stringify({sourceEvent:randomUUID(),items:[{lineId:raceRestockDetails.lines[0].id,quantity:"1",lotCode:"EDGE-RACE-RESTOCK",expiresOn:null,binId:bin.id}]})});
  const loserIndex=raceStates.findIndex(row=>row.state==="CONFLICT"),loserSale=loserIndex===0?raceSale1:raceSale2,raceQueue=await supervisor.request(`sync/offline/conflicts?branchId=${branch.id}&status=OPEN`);
  assert.ok(raceQueue.some(row=>row.sale_id===loserSale),"second terminal conflict appears in authorized supervisor queue");
  const raceDetail=await supervisor.request(`sync/offline/conflicts/${loserSale}`);assert.equal(raceDetail.payloadIntegrityValid,true);assert.equal(raceDetail.terminal_id,loserIndex===0?terminal.id:terminal2.id);
  await ensureFreshStepUp(supervisor,fixture.approver);await ensureFreshStepUp(reviewer2,fixture.reviewer2);
  const raceDecisionPath=`sync/offline/conflicts/${loserSale}/decision`,raceDecisionBody=JSON.stringify({action:"RETRY",reason:"Verified GRN replenishment; retry original offline sale"});
  const concurrentDecisions=await Promise.allSettled([supervisor.request(raceDecisionPath,{method:"POST",body:raceDecisionBody}),reviewer2.request(raceDecisionPath,{method:"POST",body:raceDecisionBody})]);
  assert.equal(concurrentDecisions.filter(result=>result.status==="fulfilled").length,1,`exactly one reviewer decision commits: ${JSON.stringify(concurrentDecisions.map(result=>result.status))}`);
  assert.equal(concurrentDecisions.filter(result=>result.status==="rejected").length,1,"competing reviewer decision receives controlled conflict");
  let raceResolved;
  for(let attempt=0;attempt<120;attempt++){const row=loserIndex===0?readLocal("SELECT state FROM edge_outbox WHERE sale_id=?",loserSale)[0]:readLocal2("SELECT state FROM edge_outbox WHERE sale_id=?",loserSale)[0];if(row?.state==="SYNCED"){raceResolved=await supervisor.request(`sync/offline/conflicts/${loserSale}`);if(raceResolved.status==="RESOLVED")break;}await pause(500);}
  assert.equal(raceResolved?.status,"RESOLVED","worker must persist the post-commit retry acknowledgement");assert.equal(raceResolved.events.filter(event=>event.action==="RETRY_REQUESTED").length,1);assert.equal(raceResolved.events.filter(event=>event.action==="RETRY_SUCCEEDED").length,1);
  const raceFinal=(await db.query("SELECT (SELECT count(*)::int FROM retail.sales WHERE id=ANY($1::uuid[])) AS sales,(SELECT count(*)::int FROM retail.tenders WHERE sale_id=ANY($1::uuid[])) AS payments,(SELECT count(*)::int FROM retail.stock_movements WHERE reference_id=ANY($1::uuid[]) AND kind='sale') AS deductions,(SELECT quantity::text FROM retail.stock WHERE branch_id=$2 AND product_id=$3) AS stock",[[raceSale1,raceSale2],branch.id,competitionProduct.id])).rows[0];
  assert.deepEqual(raceFinal,{sales:2,payments:2,deductions:2,stock:"0.000"});
  assert.equal((await client.request(`pos/shifts/${shift.id}/reconciliation`)).expectedCash,"900.0000");
  assert.equal((await cashier2.request(`pos/shifts/${shift2.id}/reconciliation`)).expectedCash,"100.0000");
  assert.equal(readLocal("SELECT count(*) AS n FROM edge_conflict_events WHERE sale_id=?",raceSale1)[0].n+readLocal2("SELECT count(*) AS n FROM edge_conflict_events WHERE sale_id=?",raceSale2)[0].n,1);
  console.log("OFFLINE_SUPERVISOR_CONFLICT_RESOLUTION_PASS",JSON.stringify({...raceFinal,concurrentDecisionStatuses:concurrentDecisions.map(result=>result.status),status:raceResolved.status,auditEvents:raceResolved.events.length}));
  await ensureFreshStepUp(client,fixture.cashier);
  const shortAuthorization=await client.request("sync/offline/authorization",{method:"POST",body:JSON.stringify({branchId:branch.id,terminalId:terminal.id,cashierId:me.userId,expiresAt:new Date(Date.now()+5000).toISOString()})});checkSignature(shortAuthorization.authorization);
  await local("/cache",{authorization:shortAuthorization.authorization,snapshot:snapshot.snapshot,publicKey,organizationId:me.organizationId,branchId:branch.id,terminalId:terminal.id,cashierId:me.userId});
  const expiryReconnectSale=randomUUID();connected=false;
  await local("/offline/sale",{saleId:expiryReconnectSale,sequence:6,organizationId:me.organizationId,branchId:branch.id,terminalId:terminal.id,cashierId:me.userId,shiftId:shift.id,authorization:shortAuthorization.authorization,snapshot:snapshot.snapshot,publicKey,lines:[{productId:product.id,quantity:"1"}],cashAmount:"100.00"});
  await pause(6000);
  const expiredNewSaleId=randomUUID(),expiredReconnectAttempt=await localAttempt("/offline/sale",{saleId:expiredNewSaleId,sequence:7,organizationId:me.organizationId,branchId:branch.id,terminalId:terminal.id,cashierId:me.userId,shiftId:shift.id,authorization:shortAuthorization.authorization,snapshot:snapshot.snapshot,publicKey,lines:[{productId:product.id,quantity:"1"}],cashAmount:"100.00"});
  assert.equal(expiredReconnectAttempt.status,400);assert.equal(expiredReconnectAttempt.body.code,"OFFLINE_AUTHORIZATION_EXPIRED");assert.equal(readLocal("SELECT count(*) AS n FROM offline_sales WHERE id=?",expiredNewSaleId)[0].n,0);
  connected=true;let expiryReconnectSynced=false;
  for(let attempt=0;attempt<90;attempt++){const row=readLocal("SELECT state FROM edge_outbox WHERE sale_id=?",expiryReconnectSale)[0];if(row?.state==="SYNCED"){expiryReconnectSynced=true;break;}if(row?.state==="CONFLICT")throw new Error("A legitimately journaled pre-expiry sale failed online reconnect");await pause(500);}
  assert.ok(expiryReconnectSynced,"a legitimate transaction journaled before authorization expiry survives reconnect");
  const expiryReconnectEffects=(await db.query("SELECT (SELECT count(*)::int FROM retail.sales WHERE id=$1) AS sales,(SELECT count(*)::int FROM retail.tenders WHERE sale_id=$1) AS payments,(SELECT count(*)::int FROM retail.stock_movements WHERE reference_id=$1 AND kind='sale') AS deductions,(SELECT quantity::text FROM retail.stock WHERE branch_id=$2 AND product_id=$3) AS stock",[expiryReconnectSale,branch.id,product.id])).rows[0];
  assert.deepEqual(expiryReconnectEffects,{sales:1,payments:1,deductions:1,stock:"2.000"});assert.equal((await client.request(`pos/shifts/${shift.id}/reconciliation`)).expectedCash,"1000.0000");
  console.log("OFFLINE_EXPIRED_AUTH_RECONNECT_POLICY_PASS",JSON.stringify({...expiryReconnectEffects,outbox:readLocal("SELECT state FROM edge_outbox WHERE sale_id=?",expiryReconnectSale)[0].state,createdAfterExpiry:expiredReconnectAttempt.body.code,policy:"pre-expiry-journaled sales may sync while current session and terminal remain valid"}));
  await local("/cache",{authorization:authorization.authorization,snapshot:snapshot.snapshot,publicKey,organizationId:me.organizationId,branchId:branch.id,terminalId:terminal.id,cashierId:me.userId});
  const revokedRetrySale=randomUUID();
  await local2("/offline/sale",{saleId:revokedRetrySale,sequence:2,organizationId:me.organizationId,branchId:branch.id,terminalId:terminal2.id,cashierId:cashier2Auth.me.userId,shiftId:shift2.id,authorization:authorization2.authorization,snapshot:snapshot2.snapshot,publicKey,lines:[{productId:competitionProduct.id,quantity:"1"}],cashAmount:"100.00"});
  let revokedRetryConflict;
  for(let attempt=0;attempt<60;attempt++){const row=readLocal2("SELECT state,last_error FROM edge_outbox WHERE sale_id=?",revokedRetrySale)[0];if(row?.state==="CONFLICT"){revokedRetryConflict=row;break;}if(row?.state==="SYNCED")throw new Error("No-stock terminal retry scenario unexpectedly synchronized");await pause(500);}
  assert.ok(revokedRetryConflict,"second terminal conflict is durably reported before revocation");
  await ensureFreshStepUp(ownerClient,fixture.requester);await ensureFreshStepUp(supervisor,fixture.approver);
  const pendingRevokeRestock=await ownerClient.request("inventory/grns",{method:"POST",body:JSON.stringify({branchId:branch.id,supplierReference:`${supplier.id}-REVOKED-RETRY-PENDING`,sourceEvent:randomUUID(),lines:[{productId:competitionProduct.id,quantity:"1",unit:"each",unitCost:"50.00"}]})});
  await supervisor.request(`inventory/grns/${pendingRevokeRestock.id}/approve`,{method:"POST",body:JSON.stringify({sourceEvent:randomUUID()})});
  const pendingRevokeDetails=await ownerClient.request(`inventory/grns/${pendingRevokeRestock.id}`);
  await ownerClient.request(`inventory/grns/${pendingRevokeRestock.id}/receive`,{method:"POST",body:JSON.stringify({sourceEvent:randomUUID(),items:[{lineId:pendingRevokeDetails.lines[0].id,quantity:"1",lotCode:"EDGE-REVOKED-RETRY",expiresOn:null,binId:bin.id}]})});
  assert.equal((await db.query("SELECT quantity::text FROM inventory.availability WHERE organization_id=$1 AND branch_id=$2 AND product_id=$3",[me.organizationId,branch.id,competitionProduct.id])).rows[0].quantity,"1.000");
  // The approval is committed while edge transport is down. Revoke the bound
  // terminal before it can receive the retry command; the stale session must
  // not be able to resume the posting after connectivity returns.
  connected=false;
  const pendingRetry=await supervisor.request(`sync/offline/conflicts/${revokedRetrySale}/decision`,{method:"POST",body:JSON.stringify({action:"RETRY",reason:"Verified replenishment before terminal revocation race"})});
  assert.equal(pendingRetry.status,"RETRY_REQUESTED");
  await ensureFreshStepUp(ownerClient,fixture.requester);await ensureFreshStepUp(supervisor,fixture.approver);
  const revoke2=await ownerClient.request("security/approvals",{method:"POST",body:JSON.stringify({action:"security.device.revoke",targetId:device2.id,branchId:branch.id})});
  const revoke2Csrf=await supervisor.request("auth/csrf");await supervisor.request(`security/approvals/${revoke2.id}/decision`,{method:"POST",headers:{"x-csrf-token":revoke2Csrf.csrfToken},body:JSON.stringify({approve:true})});
  await ownerClient.request(`security/devices/${device2.id}/revoke`,{method:"POST",body:JSON.stringify({approvalId:revoke2.id})});
  connected=true;
  const staleRetrySession=await fetch(`${origin}/api/v1/auth/me`,{headers:{cookie:cashier2.cookieHeader()}});assert.equal(staleRetrySession.status,401,"terminal revocation invalidates the session while retry authorization is pending");
  const staleRetryCommand=await fetch(`${origin}/api/v1/sync/offline/conflicts/${revokedRetrySale}/command`,{headers:{cookie:cashier2.cookieHeader()}});assert.equal(staleRetryCommand.status,401,"revoked terminal cannot fetch the queued retry command");
  await pause(1500);
  const revokedRetryEffects=(await db.query("SELECT (SELECT status FROM branch_sync.offline_conflicts WHERE sale_id=$1) AS status,(SELECT count(*)::int FROM retail.sales WHERE id=$1) AS sales,(SELECT count(*)::int FROM retail.tenders WHERE sale_id=$1) AS payments,(SELECT count(*)::int FROM retail.stock_movements WHERE reference_id=$1 AND kind='sale') AS deductions,(SELECT quantity::text FROM retail.stock WHERE branch_id=$2 AND product_id=$3) AS stock",[revokedRetrySale,branch.id,competitionProduct.id])).rows[0];
  assert.deepEqual(revokedRetryEffects,{status:"RETRY_REQUESTED",sales:0,payments:0,deductions:0,stock:"1.000"});
  const retainedRevokedRetry=readLocal2("SELECT state,payload_hash FROM offline_sales WHERE id=?",revokedRetrySale)[0];assert.equal(retainedRevokedRetry.state,"CONFLICT");assert.ok(retainedRevokedRetry.payload_hash);
  const retryRevocationAudit=(await db.query("SELECT action FROM identity.audit_records WHERE target_id=ANY($1::text[]) AND action=ANY($2::text[]) ORDER BY action",[[device2.id,terminal2.id],["security.device.revoked","security.terminal.revoked"]])).rows;
  assert.deepEqual(retryRevocationAudit.map(row=>row.action),["security.device.revoked","security.terminal.revoked"]);
  console.log("OFFLINE_TERMINAL_REVOKED_WITH_RETRY_PENDING_PASS",JSON.stringify({...revokedRetryEffects,terminal2Revoked:true,retryDecision:pendingRetry.status,staleSession:staleRetrySession.status,commandStatus:staleRetryCommand.status,localState:retainedRevokedRetry.state,auditEvents:retryRevocationAudit.length}));
  // Revoke the enrolled device through the normal independent approval flow.
  await ensureFreshStepUp(ownerClient,fixture.requester);await ensureFreshStepUp(supervisor,fixture.approver);
  const revokeRequest=await ownerClient.request("security/approvals",{method:"POST",body:JSON.stringify({action:"security.device.revoke",targetId:device.id,branchId:branch.id})});
  const decisionCsrf=await supervisor.request("auth/csrf");
  const decision=await supervisor.request(`security/approvals/${revokeRequest.id}/decision`,{method:"POST",headers:{"x-csrf-token":decisionCsrf.csrfToken},body:JSON.stringify({approve:true})});
  await ownerClient.request(`security/devices/${device.id}/revoke`,{method:"POST",body:JSON.stringify({approvalId:revokeRequest.id})});
  const staleSession=await fetch(`${origin}/api/v1/auth/me`,{headers:{cookie:client.cookieHeader()}});assert.equal(staleSession.status,401,"revoking the paired terminal invalidates its previously authenticated cashier session");
  const reusedPairClient=createAuthClient(origin,origin),reuseCsrf=await reusedPairClient.request("auth/csrf");
  const reusedCredential=await fetch(`${origin}/api/v1/auth/pair-device`,{method:"POST",headers:{origin,cookie:reusedPairClient.cookieHeader(),"content-type":"application/json","x-csrf-token":reuseCsrf.csrfToken},body:JSON.stringify({credential:device.credential})});
  assert.equal(reusedCredential.status,401,"the pre-pair terminal credential cannot be reused after pairing/revocation");
  const revokedOfflineSale=randomUUID();
  await local("/offline/sale",{saleId:revokedOfflineSale,sequence:8,organizationId:me.organizationId,branchId:branch.id,terminalId:terminal.id,cashierId:me.userId,shiftId:shift.id,authorization:authorization.authorization,snapshot:snapshot.snapshot,publicKey,lines:[{productId:product.id,quantity:"1"}],cashAmount:"100.00"});
  let revocationConflict;
  for(let attempt=0;attempt<60;attempt++){const row=readLocal("SELECT state,last_error FROM edge_outbox WHERE sale_id=?",revokedOfflineSale)[0];if(row?.state==="CONFLICT"){revocationConflict=row;break;}if(row?.state==="SYNCED")throw new Error("Revoked terminal's queued sale unexpectedly synchronized");await pause(500);}
  assert.ok(revocationConflict,"Revoked terminal sync must be retained for recovery");
  const revokedState=(await db.query('SELECT t.active,d.revoked_at IS NOT NULL AS revoked FROM public."Terminal" t JOIN identity.trusted_devices d ON d.terminal_id=t.id WHERE d.id=$1',[device.id])).rows[0];
  assert.deepEqual(revokedState,{active:false,revoked:true});
  const revokedSaleCount=(await db.query("SELECT count(*)::int AS n FROM retail.sales WHERE id=$1",[revokedOfflineSale])).rows[0].n;assert.equal(revokedSaleCount,0);
  const revocationAudit=(await db.query("SELECT action,target_id FROM identity.audit_records WHERE target_id=ANY($1::text[]) AND action=ANY($2::text[]) ORDER BY action",[[device.id,terminal.id],["security.device.revoked","security.terminal.revoked"]])).rows;
  assert.deepEqual(revocationAudit,[{action:"security.device.revoked",target_id:device.id},{action:"security.terminal.revoked",target_id:terminal.id}]);
  const retainedRevokedSale=readLocal("SELECT state,payload_hash FROM offline_sales WHERE id=?",revokedOfflineSale)[0],retainedRevokedOutbox=readLocal("SELECT state,attempts,last_error FROM edge_outbox WHERE sale_id=?",revokedOfflineSale)[0];
  assert.ok(retainedRevokedSale?.payload_hash,"revoked-device transaction evidence must remain durably journaled");assert.equal(retainedRevokedSale.state,"CONFLICT");assert.equal(retainedRevokedOutbox.state,"CONFLICT");assert.ok(retainedRevokedOutbox.attempts>=1);
  assert.ok(decision);
  console.log("OFFLINE_REVOKED_TERMINAL_RECONNECT_CONFLICT_PASS",JSON.stringify({state:"CONFLICT",error:revocationConflict.last_error,terminal:revokedState,centralSales:revokedSaleCount,retained:true,auditEvents:revocationAudit.length,staleSession:staleSession.status,reusedCredential:reusedCredential.status}));
} catch (error) { console.error("OFFLINE_E2E_FAILED:", error.message); process.exitCode = 1; }
finally {
  stopOwnedProcess(edge2); stopOwnedProcess(edge); stopOwnedProcess(api);
  if (proxy) { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); }
  if (db) await db.end();
  try { cleanupServices(compose, env, root); } catch (error) { console.error(error.message); process.exitCode = 1; }
  rmSync(temp, { recursive: true, force: true });
}
