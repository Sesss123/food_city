import { createHash, randomBytes, randomUUID } from "node:crypto";
import { totp } from "./lib/e2e-totp.mjs";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { browserCookie, createBrowserAuthBridge } from "./lib/playwright-auth-bridge.mjs";
import { waitForReady, stopOwnedProcess, startServices, migrateDatabase, cleanupServices, startApiProcess } from "./lib/native-test-lifecycle.mjs";
const { Client } = createRequire(new URL("../apps/api/package.json", import.meta.url))("pg");

const root = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/^\//, "").replaceAll("/", "\\");
const run = (cmd, args, env, cwd = root) => {
  const result = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: "inherit", shell: process.platform === "win32" });
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${result.status ?? "signal"})`);
};
const port = 0, redisPort = 0, apiPort = 33100 + (process.pid % 1000);
const password = randomBytes(24).toString("hex");
const redisPassword = randomBytes(24).toString("hex");
const ownerPassword = "NativeP0_03A_" + randomBytes(12).toString("hex");
const secondPassword = "NativeP0_03B_" + randomBytes(12).toString("hex");
const org = "p0-03a-" + randomBytes(5).toString("hex");
const work = mkdtempSync(join(tmpdir(), "retail-p0-03a-"));
const env = { NODE_ENV: "test", MFA_ENABLED: "true", PORT: String(apiPort), POSTGRES_USER: "retail_test", POSTGRES_PASSWORD: password, POSTGRES_DB: "retail_test", REDIS_PASSWORD: redisPassword, CORS_ORIGINS: `http://127.0.0.1:${apiPort}`, IDENTITY_CSRF_KEY: randomBytes(32).toString("hex"), IDENTITY_MFA_KEY: randomBytes(32).toString("hex"), IDENTITY_AUDIT_KEY: randomBytes(32).toString("hex"), BOOTSTRAP_ORG_CODE: org, BOOTSTRAP_ORG_NAME: "P0 Native Acceptance", BOOTSTRAP_OWNER_EMAIL: "owner@p0-03a.test", BOOTSTRAP_OWNER_PASSWORD: ownerPassword, BOOTSTRAP_SECOND_OWNER_EMAIL: "owner2@p0-03a.test", BOOTSTRAP_SECOND_OWNER_PASSWORD: secondPassword, NATIVE_ACCEPTANCE_MULTI_ORG: "1" };
const envFile = join(work, ".env");
const fixtureFile = join(work, "fixture.json");
env.POSTGRES_PORT = String(port);
env.REDIS_PORT = String(redisPort);
writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n"));
const overrideFile = "";
const compose = ["--env-file", envFile, "-f", "infrastructure/compose.yaml", "-p", "retail-p0-03a-" + process.pid];
let api;
let frontend;
const browserCookies = new Map();
const cookies = new Map();
function cookieHeader() { return [...cookies].map(([k, v]) => `${k}=${v}`).join("; "); }
async function request(path, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  const cookie = cookieHeader(); if (cookie) headers.cookie = cookie;
  if (options.method && options.method !== "GET") headers.origin ??= `http://127.0.0.1:${apiPort}`;
  if (options.method && options.method !== "GET" && !headers["x-csrf-token"]) headers["x-csrf-token"] = cookies.get("retail_csrf") ?? "";
  if (options.body) headers["content-type"] = "application/json";
  const response = await fetch(`http://127.0.0.1:${apiPort}/api/v1/${path}`, { ...options, headers });
  const setCookies = response.headers.getSetCookie?.() ?? (response.headers.get("set-cookie") ? [response.headers.get("set-cookie")] : []);
  for (const value of setCookies) { const [pair] = value.split(";"); const separator = pair.indexOf("="); if (separator > 0) cookies.set(pair.slice(0, separator), pair.slice(separator + 1)); }
  for (const value of setCookies) { const parsed = browserCookie(value, `http://127.0.0.1:${apiPort}`); browserCookies.set(parsed.name, parsed); }
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`${options.method ?? "GET"} ${path} -> ${response.status} ${JSON.stringify(body)}`);
  return body;
}
async function waitForApi() { for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${apiPort}/api/v1/health/live`); if (r.ok) return; } catch {} await new Promise((resolve) => setTimeout(resolve, 1000)); } throw new Error("API did not become ready"); }
function stopApi() { if (!api) return; if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(api.pid), "/t", "/f"], { stdio: "ignore", shell: true }); else api.kill("SIGTERM"); api = undefined; }
async function startApi() {
  if (process.env.AUTH_POS_SMOKE === "1") env.CORS_ORIGINS = [apiPort, apiPort + 1000, apiPort + 1001, apiPort + 1002].map(port => `http://127.0.0.1:${port}`).join(",");
  api = await startApiProcess(env, root);
}
function waitForDatabase() { for (let i = 0; i < 60; i++) { const result = spawnSync("docker", ["compose", ...compose, "exec", "-T", "postgres", "pg_isready", "-U", env.POSTGRES_USER, "-d", env.POSTGRES_DB], { env: { ...process.env, ...env }, stdio: "ignore", shell: process.platform === "win32" }); if (result.status === 0) return; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); } throw new Error("PostgreSQL did not become ready"); }
try {
  // Build dist exports before opening HTTP sessions; synchronous compilation must
  // not strand active authentication connections while the event loop is blocked.
  if (process.env.AUTH_POS_SMOKE === "1") run("pnpm", ["exec", "turbo", "run", "build", "--filter=@retail/ui..."], env);
  const allocated = startServices(compose, env, root);
  const portOf = (service, containerPort) => { const result = spawnSync("docker", ["compose", ...compose, "port", service, String(containerPort)], { env: { ...process.env, ...env }, encoding: "utf8", shell: process.platform === "win32" }); if (result.status !== 0) throw new Error(`Unable to resolve ${service} port`); const match = result.stdout.trim().match(/:(\d+)$/); if (!match) throw new Error(`Invalid ${service} port output: ${result.stdout}`); return match[1]; };
  const dbPort = allocated.postgres, cachePort = allocated.redis;
  env.DATABASE_URL = `postgresql://retail_test:${password}@127.0.0.1:${dbPort}/retail_test?schema=public`;
  env.REDIS_URL = `redis://:${redisPassword}@127.0.0.1:${cachePort}`;
  writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n"));
  waitForDatabase();
  migrateDatabase(env, root);
  run("node", ["scripts/load-env.mjs", "pnpm", "security:bootstrap"], env);
  run("node", ["scripts/load-env.mjs", "pnpm", "--filter", "@retail/api", "exec", "tsx", "src/identity/native-provision.ts"], { ...env, NATIVE_FIXTURE_FILE: fixtureFile });
  const fixture = JSON.parse(readFileSync(fixtureFile, "utf8"));
  if (fixture.approver?.userId) env.PLATFORM_REVIEWER_USER_IDS = [fixture.approver.userId, fixture.reviewer2?.userId].filter(Boolean).join(",");
  await startApi();
  const authBridge = process.env.AUTH_POS_SMOKE === "1" ? createBrowserAuthBridge(`http://127.0.0.1:${apiPort}`, `http://127.0.0.1:${apiPort}`) : null;
  if (authBridge) {
    await authBridge.client.authenticate({ organization: org, email: fixture.requester.email, password: fixture.requester.password, secret: totp(fixture.requester.secret, Math.floor(Date.now() / 30000)), deviceName: "authenticated-pos-browser" });
    await authBridge.client.stepUp({ password: fixture.requester.password, code: totp(fixture.requester.secret, Math.floor(Date.now() / 30000) + 1) });
    for (const [key, value] of authBridge.client.cookies) cookies.set(key, value);
  } else {
  const csrf = await request("auth/csrf");
  cookies.set("csrf", csrf.csrfToken);
  const login = await request("auth/login", { method: "POST", headers: { "x-csrf-token": csrf.csrfToken }, body: JSON.stringify({ organization: org, email: fixture.requester.email, password: fixture.requester.password, deviceName: "native-p0-03a" }) });
  if (login.mfaRequired) { const challengeCode = totp(fixture.secret, Math.floor(Date.now() / 30000)); await request("auth/mfa/challenge", { method: "POST", headers: { "x-csrf-token": csrf.csrfToken }, body: JSON.stringify({ code: challengeCode }) }); }
  if (!login.mfaRequired && !login.authenticated) throw new Error(`Authentication did not issue a session: ${JSON.stringify(login)}`);
  await request("auth/me");
  await request("auth/step-up", { method: "POST", body: JSON.stringify({ password: fixture.requester.password, code: totp(fixture.requester.secret, Math.floor(Date.now() / 30000) + 1) }) });
  }
  const me = await request("auth/me");
  const branches = await request("security/branches");
  const branch = await request("security/branches", { method: "POST", body: JSON.stringify({ code: "NATIVE01", name: "Native Acceptance Branch", timezone: "Asia/Colombo", active: true }) });
  if (!branches || !branch.id) throw new Error("Branch mutation did not return an id");
  let conflictOtherBranchId = "";
  if (process.env.OFFLINE_CONFLICT_UI === "1") {
    const otherBranch = await request("security/branches", { method: "POST", body: JSON.stringify({ code: "NATIVE02", name: "Native Conflict Isolation Branch", timezone: "Asia/Colombo", active: true }) });
    if (!otherBranch.id || otherBranch.id === branch.id) throw new Error("Conflict isolation branch was not provisioned");
    conflictOtherBranchId = otherBranch.id;
  }
  const db = new Client({ connectionString: env.DATABASE_URL }); await db.connect();
  const dbCheck = await db.query('SELECT count(*)::int AS count FROM public."Branch" WHERE code=$1 AND "organizationId"=(SELECT id FROM public."Organization" WHERE code=$2)', ["NATIVE01", org]); await db.end();
  if (dbCheck.rows[0]?.count !== 1) throw new Error(`PostgreSQL branch assertion failed: ${JSON.stringify(dbCheck.rows)}`);
  const terminal = await request("security/terminals", { method: "POST", body: JSON.stringify({ branchId: branch.id, code: "POS01" }) });
  if (!terminal.id) throw new Error("Terminal registration did not return an id");
  const requesterBrowserState = authBridge ? authBridge.storageState() : { cookies: [...browserCookies.values()], origins: [] };
  async function runBrowserSmoke() {
    const frontendPort = apiPort + 1000;
    const frontendUrl = `http://127.0.0.1:${frontendPort}`;
    // Same-origin Vite proxy preserves the production cookie and CSRF contract.
    const state = join(work, "browser-state.json");
    writeFileSync(state, JSON.stringify(requesterBrowserState), { mode: 0o600 });
    const supervisorState = join(work, "supervisor-state.json");
    writeFileSync(supervisorState, JSON.stringify(supervisorBrowserState), { mode: 0o600 });
    const restrictedState = join(work, "restricted-state.json");
    const staffRestrictedState = join(work, "staff-restricted-state.json");
    const paymentState = join(work, "payment-reviewer-state.json");
    if (process.env.ERP_ACCEPTANCE === "1") {
      const paymentReviewer = createBrowserAuthBridge(`http://127.0.0.1:${apiPort}`, `http://127.0.0.1:${apiPort}`);
      await paymentReviewer.client.authenticate({ organization: org, email: fixture.reviewer2.email, password: fixture.reviewer2.password, secret: totp(fixture.reviewer2.secret, Math.floor(Date.now() / 30000)), deviceName: "payment-authorizer-browser" });
      await paymentReviewer.client.stepUp({ password: fixture.reviewer2.password, code: totp(fixture.reviewer2.secret, Math.floor(Date.now() / 30000) + 1) });
      writeFileSync(paymentState, JSON.stringify(paymentReviewer.storageState()), { mode: 0o600 });
    }
    if (process.env.FINANCIAL_ADVANCED === "1" || process.env.SECURITY_ONLY === "1" || process.env.OFFLINE_ONLY === "1") {
      const restricted = createBrowserAuthBridge(`http://127.0.0.1:${apiPort}`, `http://127.0.0.1:${apiPort}`);
      await restricted.client.authenticate({ organization: org, email: fixture.cashier.email, password: fixture.cashier.password, secret: totp(fixture.cashier.secret, Math.floor(Date.now() / 30000)), deviceName: "restricted-cashier-browser", ...(process.env.OFFLINE_CONFLICT_UI === "1" ? { branchId: branch.id } : {}) });
      await restricted.client.stepUp({ password: fixture.cashier.password, code: totp(fixture.cashier.secret, Math.floor(Date.now() / 30000) + 1) });
      writeFileSync(restrictedState, JSON.stringify(restricted.storageState()), { mode: 0o600 });
    }
    if (process.env.SECURITY_ONLY === "1" || process.env.UI_AUDIT === "1") {
      const staffRestricted = createBrowserAuthBridge(`http://127.0.0.1:${apiPort}`, `http://127.0.0.1:${apiPort}`);
      await staffRestricted.client.authenticate({ organization: org, email: fixture.staffLimited.email, password: fixture.staffLimited.password, secret: totp(fixture.staffLimited.secret, Math.floor(Date.now() / 30000)), deviceName: "staff-permission-boundary-browser" });
      await staffRestricted.client.stepUp({ password: fixture.staffLimited.password, code: totp(fixture.staffLimited.secret, Math.floor(Date.now() / 30000) + 1) });
      writeFileSync(staffRestrictedState, JSON.stringify(staffRestricted.storageState()), { mode: 0o600 });
    }
    frontend = spawn(process.platform === "win32" ? "pnpm.cmd" : "pnpm", ["--filter", "@retail/pos-web", "exec", "vite", "--host", "127.0.0.1", "--port", String(frontendPort), "--strictPort"], { cwd: root, env: { ...process.env, VITE_API_URL: `http://127.0.0.1:${apiPort}` }, stdio: "inherit", shell: process.platform === "win32" });
    try {
      await waitForReady(frontendUrl);
      const extra = [];
      try {
        if (process.env.UI_AUDIT === "1") for (const [index, app] of ["admin-web", "warehouse-web"].entries()) {
          extra.push(spawn(process.platform === "win32" ? "pnpm.cmd" : "pnpm", ["--filter", `@retail/${app}`, "exec", "vite", "--host", "127.0.0.1", "--port", String(frontendPort + index + 1), "--strictPort"], { cwd: root, env: { ...process.env, VITE_API_URL: `http://127.0.0.1:${apiPort}` }, stdio: "inherit", shell: process.platform === "win32" }));
          await waitForReady(`http://127.0.0.1:${frontendPort + index + 1}`);
        }
        const artifacts = join(root, "test-results", `auth-pos-${randomUUID()}`);
        console.log(`Authenticated browser artifacts: ${artifacts}`);
        const playwrightEnvironment = { AUTH_POS_URL: frontendUrl, AUTH_POS_API: `http://127.0.0.1:${apiPort}`, AUTH_POS_ORG_CODE: org, AUTH_POS_STATE: state, AUTH_POS_SUPERVISOR_STATE: supervisorState, AUTH_POS_PAYMENT_STATE: paymentState, AUTH_POS_RESTRICTED_STATE: restrictedState, AUTH_POS_STAFF_RESTRICTED_STATE: staffRestrictedState, AUTH_POS_FIXTURE_FILE: fixtureFile, AUTH_POS_DATABASE_URL: env.DATABASE_URL, AUTH_POS_BARCODE: testBarcode, AUTH_POS_PRODUCT_ID: product.id, AUTH_POS_ARTIFACTS: artifacts, AUTH_POS_CONFLICT_OTHER_BRANCH: conflictOtherBranchId };
        if (process.env.SECURITY_ONLY === "1") {
          // Staff tests need the limited cashier to remain enabled; the terminal
          // lifecycle suite intentionally disables that identity. Keep the two
          // real-browser suites serial in their business-safe order.
          const securitySpecs = process.env.OFFLINE_CONFLICT_UI === "1" ? ["offline-conflicts.spec.ts"] : ["staff-workflow.spec.ts", "security-lifecycle.spec.ts"];
          for (const spec of securitySpecs)
            run("pnpm", ["exec", "playwright", "test", "--config", "playwright.auth-pos.config.ts", spec], { ...playwrightEnvironment, AUTH_POS_CONFLICT_ID: process.env.AUTH_POS_CONFLICT_ID, AUTH_POS_CONFLICT_RETRY_ID: process.env.AUTH_POS_CONFLICT_RETRY_ID, AUTH_POS_CONFLICT_ESCALATE_ID: process.env.AUTH_POS_CONFLICT_ESCALATE_ID, AUTH_POS_CONFLICT_BRANCH: process.env.AUTH_POS_CONFLICT_BRANCH });
        } else {
          const specs = process.env.ERP_ONLY === "1" ? ["erp-workflow.spec.ts"] : process.env.OFFLINE_ONLY === "1" ? ["offline-failure.spec.ts"] : [];
          if (process.env.OFFLINE_CONFLICT_UI === "1") specs.push("offline-conflicts.spec.ts");
          run("pnpm", ["exec", "playwright", "test", "--config", "playwright.auth-pos.config.ts", ...specs], playwrightEnvironment);
        }
        if (process.env.UI_AUDIT === "1" && process.env.ERP_ONLY !== "1" && process.env.SECURITY_ONLY !== "1") {
          const verify = new Client({ connectionString: env.DATABASE_URL }); await verify.connect();
          try {
            const totals = await verify.query('SELECT (SELECT count(*)::int FROM retail.sales WHERE branch_id=$1) AS sales,(SELECT sum(total)::text FROM retail.sales WHERE branch_id=$1) AS total,(SELECT sum(r.amount)::text FROM retail.refunds r JOIN retail.sales s ON s.id=r.sale_id WHERE s.branch_id=$1) AS refunded,(SELECT quantity::text FROM retail.stock WHERE branch_id=$1 AND product_id=$2) AS stock,(SELECT variance::text FROM retail.shifts WHERE id=$3 AND closed_at IS NOT NULL) AS variance', [branch.id, product.id, shift.id]);
            const row = totals.rows[0];
            const advanced = process.env.FINANCIAL_ADVANCED === "1";
            if (row.sales !== (advanced ? 2 : 1) || row.total !== (advanced ? '299.0000' : '200.0000') || row.refunded !== row.total || row.stock !== '5.000' || row.variance !== '0.0000') throw new Error(`Browser financial reconciliation failed: ${JSON.stringify(row)}`);
            const [effects] = (await verify.query(`SELECT
              (SELECT count(*)::int FROM retail.sale_lines l JOIN retail.sales s ON s.id=l.sale_id WHERE s.branch_id=$1) AS lines,
              (SELECT sum(l.quantity)::text FROM retail.sale_lines l JOIN retail.sales s ON s.id=l.sale_id WHERE s.branch_id=$1) AS sold,
              (SELECT sum(l.returned_quantity)::text FROM retail.sale_lines l JOIN retail.sales s ON s.id=l.sale_id WHERE s.branch_id=$1) AS returned,
              (SELECT count(*)::int FROM retail.tenders t JOIN retail.sales s ON s.id=t.sale_id WHERE s.branch_id=$1) AS payments,
              (SELECT sum(t.amount)::text FROM retail.tenders t JOIN retail.sales s ON s.id=t.sale_id WHERE s.branch_id=$1) AS tender,
              (SELECT sum(change)::text FROM retail.sales WHERE branch_id=$1) AS change,
              (SELECT count(*)::int FROM retail.refunds r JOIN retail.sales s ON s.id=r.sale_id WHERE s.branch_id=$1) AS refunds,
              (SELECT count(*)::int FROM retail.stock_movements WHERE branch_id=$1 AND kind='sale') AS deductions,
              (SELECT count(*)::int FROM retail.stock_movements WHERE branch_id=$1 AND kind='refund') AS restorations,
              (SELECT count(*)::int FROM identity.audit_records WHERE branch_id=$1 AND action='pos.refund.completed') AS refund_audits`, [branch.id])).rows;
            if (effects.lines !== (advanced ? 2 : 1) || effects.sold !== (advanced ? '3.000' : '2.000') || effects.returned !== effects.sold || effects.payments !== (advanced ? 2 : 1) || effects.tender !== (advanced ? '500.0000' : '300.0000') || effects.change !== (advanced ? '201.0000' : '100.0000') || effects.refunds !== (advanced ? 3 : 2) || effects.deductions !== (advanced ? 2 : 1) || effects.restorations !== (advanced ? 3 : 2) || effects.refund_audits !== effects.refunds) throw new Error(`Browser financial cardinality failed: ${JSON.stringify(effects)}`);
            if (advanced) {
              const [tax] = (await verify.query("SELECT sum(tax)::text AS tax,sum(discount)::text AS discount FROM retail.sales WHERE branch_id=$1", [branch.id])).rows;
              const variances = (await verify.query("SELECT expected_cash::text,counted_cash::text,variance::text FROM retail.shifts WHERE terminal_id=$1 AND variance<>0", [terminal.id])).rows;
              if (tax.tax !== '9.0000' || tax.discount !== '10.0000' || variances.length !== 1 || variances[0].variance !== '-5.0000') throw new Error(`Tax/variance reconciliation failed: ${JSON.stringify({ tax, variances })}`);
              console.log('BROWSER_TAX_VARIANCE_PASS', JSON.stringify({ tax, variances }));
              const [ledger] = (await verify.query(`SELECT
                (SELECT count(*)::int FROM finance.journals WHERE branch_id=$1 AND source_kind='retail.sales' AND state='posted') AS sale_journals,
                (SELECT count(*)::int FROM finance.journals WHERE branch_id=$1 AND source_kind='retail.refunds' AND state='posted') AS refund_journals,
                (SELECT count(*)::int FROM (SELECT j.id FROM finance.journals j JOIN finance.lines l ON l.journal_id=j.id WHERE j.branch_id=$1 GROUP BY j.id HAVING sum(l.debit)<>sum(l.credit)) q) AS unbalanced,
                (SELECT sum(l.credit)::text FROM finance.lines l JOIN finance.journals j ON j.id=l.journal_id JOIN finance.mappings m ON m.account_id=l.account_id AND m.branch_id=j.branch_id WHERE j.branch_id=$1 AND m.role='output_tax') AS tax_credits,
                (SELECT sum(l.debit)::text FROM finance.lines l JOIN finance.journals j ON j.id=l.journal_id JOIN finance.mappings m ON m.account_id=l.account_id AND m.branch_id=j.branch_id WHERE j.branch_id=$1 AND m.role='output_tax') AS tax_debits,
                (SELECT sum(l.debit-l.credit)::text FROM finance.lines l JOIN finance.journals j ON j.id=l.journal_id JOIN finance.mappings m ON m.account_id=l.account_id AND m.branch_id=j.branch_id WHERE j.branch_id=$1 AND m.role='inventory') AS inventory_value,
                (SELECT count(*)::int FROM retail.cash_movements WHERE shift_id IN (SELECT id FROM retail.shifts WHERE terminal_id=$2)) AS cash_movements`, [branch.id, terminal.id])).rows;
              if (ledger.sale_journals !== 2 || ledger.refund_journals !== 3 || ledger.unbalanced !== 0 || ledger.tax_credits !== '9.0000' || ledger.tax_debits !== '9.0000' || ledger.inventory_value !== '250.0000' || ledger.cash_movements !== 0) throw new Error(`Posted ledger reconciliation failed: ${JSON.stringify(ledger)}`);
              console.log('BROWSER_POSTED_LEDGER_PASS', JSON.stringify(ledger));
            }
            console.log('BROWSER_FINANCIAL_CARDINALITY_PASS', JSON.stringify(effects));
            console.log('BROWSER_POSTGRES_FINANCIAL_PASS', JSON.stringify(row));
          } finally { await verify.end(); }
        }
      } finally { for (const child of extra) stopOwnedProcess(child); }
    } finally { stopOwnedProcess(frontend); frontend = undefined; }
  }
  const terminalDb = new Client({ connectionString: env.DATABASE_URL }); await terminalDb.connect();
  const terminalRow = await terminalDb.query('SELECT count(*)::int AS count FROM public."Terminal" WHERE id=$1 AND "branchId"=$2 AND "organizationId"=(SELECT id FROM public."Organization" WHERE code=$3)', [terminal.id, branch.id, org]); await terminalDb.end();
  if (terminalRow.rows[0]?.count !== 1) throw new Error(`PostgreSQL terminal assertion failed: ${JSON.stringify(terminalRow.rows)}`);
  const duplicateTerminal = await fetch(`http://127.0.0.1:${apiPort}/api/v1/security/terminals`, { method: "POST", headers: { "content-type": "application/json", cookie: cookieHeader(), origin: `http://127.0.0.1:${apiPort}`, "x-csrf-token": cookies.get("retail_csrf") }, body: JSON.stringify({ branchId: branch.id, code: "POS01" }) });
  if (![400, 409].includes(duplicateTerminal.status)) throw new Error(`Duplicate terminal request was not rejected: ${duplicateTerminal.status}`);
  const staffEmail = `cashier-${randomUUID()}@p0-03a.test`, staffPassword = `Cashier_${randomUUID().replaceAll("-", "")}`;
  const staff = await request("security/users", { method: "POST", body: JSON.stringify({ email: staffEmail, displayName: "Native Cashier", password: staffPassword }) });
  if (!staff.id) throw new Error("Staff creation did not return an id");
  const staffDb = new Client({ connectionString: env.DATABASE_URL }); await staffDb.connect();
  const staffRow = await staffDb.query('SELECT count(*)::int AS count FROM public."User" WHERE id=$1 AND "organizationId"=(SELECT id FROM public."Organization" WHERE code=$2)', [staff.id, org]); await staffDb.end();
  if (staffRow.rows[0]?.count !== 1) throw new Error(`PostgreSQL staff assertion failed: ${JSON.stringify(staffRow.rows)}`);
  const duplicateStaff = await fetch(`http://127.0.0.1:${apiPort}/api/v1/security/users`, { method: "POST", headers: { "content-type": "application/json", cookie: cookieHeader(), origin: `http://127.0.0.1:${apiPort}`, "x-csrf-token": cookies.get("retail_csrf") }, body: JSON.stringify({ email: staffEmail, displayName: "Duplicate", password: staffPassword }) });
  if (![400, 409].includes(duplicateStaff.status)) throw new Error(`Duplicate staff request was not rejected: ${duplicateStaff.status}`);
  const requesterCookies = new Map(cookies);
  cookies.clear();
  const approverCsrf = await request("auth/csrf"); cookies.set("csrf", approverCsrf.csrfToken);
  const approverLogin = await request("auth/login", { method: "POST", headers: { "x-csrf-token": approverCsrf.csrfToken }, body: JSON.stringify({ organization: org, email: fixture.approver.email, password: fixture.approver.password, deviceName: "native-p0-03e-approver" }) });
  if (approverLogin.mfaRequired) await request("auth/mfa/challenge", { method: "POST", body: JSON.stringify({ code: totp(fixture.approver.secret, Math.floor(Date.now() / 30000)) }) });
  const approverMe = await request("auth/me");
  await request("auth/step-up", { method: "POST", body: JSON.stringify({ password: fixture.approver.password, code: totp(fixture.approver.secret, Math.floor(Date.now() / 30000) + 1) }) });
  if (approverMe.userId === fixture.requester.userId) throw new Error("Requester and approver sessions are not independent");
  const approverCookies = new Map(cookies);
  const supervisorBrowserState = { cookies: [...browserCookies.values()].map(cookie => ({ ...cookie, value: approverCookies.get(cookie.name) ?? cookie.value })), origins: [] };
  if (process.env.AUTH_ACCEPTANCE_ONLY === "1") {
    let bCookies = new Map();
    let reviewer2Cookies = new Map();
    const requestWithCookies = async (jar, path, options = {}) => {
      const headers = { ...(options.headers ?? {}), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join(";") };
      if (options.method && options.method !== "GET") { headers.origin ??= `http://127.0.0.1:${apiPort}`; headers["x-csrf-token"] ??= jar.get("retail_csrf") ?? ""; }
      if (options.body) headers["content-type"] = "application/json";
      const response = await fetch(`http://127.0.0.1:${apiPort}/api/v1/${path}`, { ...options, headers });
      const setCookies = response.headers.getSetCookie?.() ?? (response.headers.get("set-cookie") ? [response.headers.get("set-cookie")] : []);
      for (const value of setCookies) { const [pair] = value.split(";"); const i = pair.indexOf("="); if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1)); }
      const body = await response.json().catch(() => null);
      return { status: response.status, body };
    };
    const requesterCookiesForAcceptance = new Map(requesterCookies);
    const createRequest = async (overrides = {}) => { cookies.clear(); for (const [key, value] of requesterCookiesForAcceptance) cookies.set(key, value); return request("pos/setup/product-master/requests", { method: "POST", body: JSON.stringify({ name: "Acceptance Product", proposedSku: `AUTH-${randomUUID().slice(0, 8)}`, barcode: `955${randomUUID().replaceAll("-", "").slice(0, 10)}`, unit: "each", description: "acceptance", ...overrides }) }); };
    const productRequest = await createRequest();
    cookies.clear(); for (const [key, value] of approverCookies) cookies.set(key, value);
    const queue = await request("pos/setup/product-master/reviewer/requests?status=PENDING");
    if (!queue.some((item) => item.id === productRequest.id)) throw new Error("Authorized reviewer queue did not contain Company A request");
    cookies.clear(); for (const [key, value] of requesterCookiesForAcceptance) cookies.set(key, value);
    const privateRows = await request("pos/setup/product-master/requests");
    if (!privateRows.some((item) => item.id === productRequest.id)) throw new Error("Company A request history did not persist");
    if (fixture.companyB) {
      cookies.clear(); await request("auth/csrf"); const bLogin = await request("auth/login", { method: "POST", body: JSON.stringify({ organization: fixture.companyB.organizationCode, email: fixture.companyB.email, password: fixture.companyB.password, deviceName: "native-company-b" }) }); if (bLogin.mfaRequired) await request("auth/mfa/challenge", { method: "POST", body: JSON.stringify({ code: totp(fixture.companyB.secret, Math.floor(Date.now() / 30000)) }) }); await request("auth/me"); await request("auth/step-up", { method: "POST", body: JSON.stringify({ password: fixture.companyB.password, code: totp(fixture.companyB.secret, Math.floor(Date.now() / 30000) + 1) }) }); const bRows = await request("pos/setup/product-master/requests"); if (bRows.some((item) => item.id === productRequest.id)) throw new Error("Cross-organization request data leaked"); bCookies = new Map(cookies); const deniedQueue = await fetch(`http://127.0.0.1:${apiPort}/api/v1/pos/setup/product-master/reviewer/requests?status=PENDING`, { headers: { cookie: cookieHeader() } }); if (deniedQueue.status !== 403) throw new Error(`Unauthorized reviewer was not denied: ${deniedQueue.status}`);
    }
    cookies.clear(); for (const [key, value] of approverCookies) cookies.set(key, value);
    const approved = await request(`pos/setup/product-master/requests/${productRequest.id}/decision`, { method: "POST", body: JSON.stringify({ status: "APPROVED", reason: "Canonical product verified" }) });
    if (approved.status !== "APPROVED" || !approved.masterProductId) throw new Error(`Approval failed: ${JSON.stringify(approved)}`);
    const masterId = approved.masterProductId;
    cookies.clear(); for (const [key, value] of requesterCookiesForAcceptance) cookies.set(key, value);
    const importedA = await request("pos/setup/product-master/import", { method: "POST", body: JSON.stringify({ masterProductId: masterId }) });
    const importedAAgain = await request("pos/setup/product-master/import", { method: "POST", body: JSON.stringify({ masterProductId: masterId }) });
    if (importedA.id !== importedAAgain.id || !importedAAgain.reused) throw new Error("Company A import was not idempotent");
    const branchA = await request("security/branches", { method: "POST", body: JSON.stringify({ code: "AUTH-A", name: "Auth A", timezone: "Asia/Colombo", active: true }) });
    await request(`pos/setup/branches/${branchA.id}/catalog`, { method: "POST", body: JSON.stringify({ productId: importedA.id, active: true }) });
    cookies.clear(); for (const [key, value] of bCookies) cookies.set(key, value);
    const importedB = await request("pos/setup/product-master/import", { method: "POST", body: JSON.stringify({ masterProductId: masterId }) });
    if (importedA.id === importedB.id || importedB.masterProductId !== masterId) throw new Error("Company A/B product isolation assertion failed");
    const acceptanceDb = new Client({ connectionString: env.DATABASE_URL }); await acceptanceDb.connect();
    const linked = await acceptanceDb.query("SELECT id,organization_id,master_product_id FROM retail.products WHERE id IN ($1,$2) ORDER BY organization_id", [importedA.id, importedB.id]);
    if (linked.rowCount !== 2 || linked.rows[0].master_product_id !== masterId || linked.rows[1].master_product_id !== masterId || linked.rows[0].organization_id === linked.rows[1].organization_id) throw new Error(`Company A/B linkage assertion failed: ${JSON.stringify(linked.rows)}`);
    const history = await acceptanceDb.query("SELECT count(*)::int AS count FROM retail.product_master_request_events WHERE request_id=$1", [productRequest.id]);
    if ((history.rows[0]?.count ?? 0) < 1) throw new Error("Approval transition history was not persisted");
    await acceptanceDb.end();
    cookies.clear(); for (const [key, value] of requesterCookiesForAcceptance) cookies.set(key, value);
    const changesRequest = await request("pos/setup/product-master/requests", { method: "POST", body: JSON.stringify({ name: "Changes Product", proposedSku: `CHG-${randomUUID().slice(0, 8)}`, barcode: `955${randomUUID().replaceAll("-", "").slice(0, 10)}`, unit: "each", description: "needs changes" }) });
    cookies.clear(); for (const [key, value] of approverCookies) cookies.set(key, value);
    const changes = await request(`pos/setup/product-master/requests/${changesRequest.id}/decision`, { method: "POST", body: JSON.stringify({ status: "NEEDS_CHANGES", reason: "Clarify unit" }) });
    if (changes.status !== "NEEDS_CHANGES") throw new Error("NEEDS_CHANGES decision failed");
    cookies.clear(); for (const [key, value] of requesterCookiesForAcceptance) cookies.set(key, value);
    const resubmitted = await request(`pos/setup/product-master/requests/${changesRequest.id}/resubmit`, { method: "POST", body: JSON.stringify({ name: "Changes Product Updated", proposedSku: `CHG-${randomUUID().slice(0, 8)}`, barcode: null, unit: "each", description: "updated" }) });
    if (resubmitted.status !== "PENDING") throw new Error("Resubmission did not return PENDING");
    const rejectedRequest = await request("pos/setup/product-master/requests", { method: "POST", body: JSON.stringify({ name: "Rejected Product", proposedSku: `REJ-${randomUUID().slice(0, 8)}`, barcode: null, unit: "each", description: "reject" }) });
    cookies.clear(); for (const [key, value] of approverCookies) cookies.set(key, value);
    const rejected = await request(`pos/setup/product-master/requests/${rejectedRequest.id}/decision`, { method: "POST", body: JSON.stringify({ status: "REJECTED", reason: "Duplicate candidate" }) });
    if (rejected.status !== "REJECTED") throw new Error("Rejection failed");
    const rejectedDb = new Client({ connectionString: env.DATABASE_URL }); await rejectedDb.connect(); const rejectedMaster = await rejectedDb.query("SELECT master_product_id FROM retail.product_master_requests WHERE id=$1", [rejectedRequest.id]); if (rejectedMaster.rows[0]?.master_product_id !== null) throw new Error("Rejected request created an unintended master association"); await rejectedDb.end();
    if (fixture.reviewer2) {
      reviewer2Cookies = new Map();
      await requestWithCookies(reviewer2Cookies, "auth/csrf");
      const r2Login = await requestWithCookies(reviewer2Cookies, "auth/login", { method: "POST", body: JSON.stringify({ organization: org, email: fixture.reviewer2.email, password: fixture.reviewer2.password, deviceName: "native-reviewer-2" }) });
      if (r2Login.body?.mfaRequired) await requestWithCookies(reviewer2Cookies, "auth/mfa/challenge", { method: "POST", body: JSON.stringify({ code: totp(fixture.reviewer2.secret, Math.floor(Date.now() / 30000)) }) });
      await requestWithCookies(reviewer2Cookies, "auth/me");
      await requestWithCookies(reviewer2Cookies, "auth/step-up", { method: "POST", body: JSON.stringify({ password: fixture.reviewer2.password, code: totp(fixture.reviewer2.secret, Math.floor(Date.now() / 30000) + 1) }) });
      const raceRequest = await createRequest();
      const raceA = new Map(approverCookies), raceB = new Map(reviewer2Cookies);
      const [decisionA, decisionB] = await Promise.all([requestWithCookies(raceA, `pos/setup/product-master/requests/${raceRequest.id}/decision`, { method: "POST", body: JSON.stringify({ status: "APPROVED", reason: "Concurrent reviewer A" }) }), requestWithCookies(raceB, `pos/setup/product-master/requests/${raceRequest.id}/decision`, { method: "POST", body: JSON.stringify({ status: "APPROVED", reason: "Concurrent reviewer B" }) })]);
      const statuses = [decisionA.status, decisionB.status]; if (statuses.filter((status) => status === 201).length !== 1 || statuses.filter((status) => status === 409).length !== 1) throw new Error(`Concurrent approval did not produce 201/409: ${statuses.join(",")}`);
      const raceDb = new Client({ connectionString: env.DATABASE_URL }); await raceDb.connect(); const raceRow = await raceDb.query("SELECT status,master_product_id FROM retail.product_master_requests WHERE id=$1", [raceRequest.id]); const raceEvents = await raceDb.query("SELECT count(*)::int AS count FROM retail.product_master_request_events WHERE request_id=$1 AND to_status='APPROVED'", [raceRequest.id]); await raceDb.end(); if (raceRow.rows[0]?.status !== "APPROVED" || !raceRow.rows[0]?.master_product_id || raceEvents.rows[0]?.count !== 1) throw new Error(`Concurrent approval database assertion failed: ${JSON.stringify({ row: raceRow.rows[0], events: raceEvents.rows[0] })}`);
      const importResults = await Promise.all(Array.from({ length: 4 }, () => requestWithCookies(new Map(requesterCookiesForAcceptance), "pos/setup/product-master/import", { method: "POST", body: JSON.stringify({ masterProductId: masterId }) }))); if (importResults.some((result) => ![200, 201].includes(result.status))) throw new Error(`Concurrent imports failed: ${JSON.stringify(importResults.map((result) => result.status))}`);
      const racePair = async (left, right) => { const first = await createRequest(left), second = await createRequest(right); const leftJar = new Map(approverCookies), rightJar = new Map(reviewer2Cookies); const outcomes = await Promise.all([requestWithCookies(leftJar, `pos/setup/product-master/requests/${first.id}/decision`, { method: "POST", body: JSON.stringify({ status: "APPROVED", reason: "Concurrent canonical check" }) }), requestWithCookies(rightJar, `pos/setup/product-master/requests/${second.id}/decision`, { method: "POST", body: JSON.stringify({ status: "APPROVED", reason: "Concurrent canonical check" }) })]); const bad = outcomes.find((result) => result.status >= 500); if (bad) throw new Error(`Concurrent canonical approval returned HTTP 500: ${bad.status}`); const verify = new Client({ connectionString: env.DATABASE_URL }); await verify.connect(); const requestRows = await verify.query("SELECT id,status,master_product_id FROM retail.product_master_requests WHERE id IN ($1,$2)", [first.id, second.id]); const masters = await verify.query("SELECT count(*)::int AS count FROM retail.product_master WHERE canonical_sku IN ($1,$2) OR primary_barcode=$3", [left.proposedSku, right.proposedSku, left.barcode ?? right.barcode]); const events = await verify.query("SELECT count(*)::int AS count FROM retail.product_master_request_events WHERE request_id IN ($1,$2) AND to_status='APPROVED'", [first.id, second.id]); await verify.end(); if (requestRows.rowCount !== 2 || (masters.rows[0]?.count ?? 0) !== 1 || (events.rows[0]?.count ?? 0) !== requestRows.rows.filter((row) => row.status === "APPROVED").length) throw new Error(`Canonical race assertion failed: ${JSON.stringify({ outcomes: outcomes.map((result) => result.status), requests: requestRows.rows, masters: masters.rows, events: events.rows })}`); return outcomes.map((result) => result.status); };
      const sameBarcode = `955${randomUUID().replaceAll("-", "").slice(0, 10)}`;
      const barcodeOutcomes = await racePair({ proposedSku: `BAR-A-${randomUUID().slice(0, 8)}`, barcode: sameBarcode }, { proposedSku: `BAR-B-${randomUUID().slice(0, 8)}`, barcode: sameBarcode });
      const sameSku = `SKU-RACE-${randomUUID().slice(0, 8)}`;
      const skuOutcomes = await racePair({ proposedSku: sameSku, barcode: `955${randomUUID().replaceAll("-", "").slice(0, 10)}` }, { proposedSku: sameSku, barcode: `955${randomUUID().replaceAll("-", "").slice(0, 10)}` });
      console.log(`HTTP_CONCURRENCY_PASS: approvals=${statuses.join(",")} imports=${importResults.map((result) => result.status).join(",")} barcode=${barcodeOutcomes.join(",")} sku=${skuOutcomes.join(",")}`);
    }
    if (process.env.AUTH_ROTATION_ONLY === "1") {
      env.PLATFORM_REVIEWER_USER_IDS = ""; writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n")); stopApi(); await startApi();
      const revokedQueue = await fetch(`http://127.0.0.1:${apiPort}/api/v1/pos/setup/product-master/reviewer/requests?status=PENDING`, { headers: { cookie: [...approverCookies].map(([k, v]) => `${k}=${v}`).join("; ") } }); if (revokedQueue.status !== 403) throw new Error(`Revoked reviewer was not denied after restart: ${revokedQueue.status}`);
      env.PLATFORM_REVIEWER_USER_IDS = fixture.reviewer2.userId; writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n")); stopApi(); await startApi();
      const replacementQueue = await fetch(`http://127.0.0.1:${apiPort}/api/v1/pos/setup/product-master/reviewer/requests?status=PENDING`, { headers: { cookie: [...reviewer2Cookies].map(([k, v]) => `${k}=${v}`).join("; ") } }); if (replacementQueue.status !== 200) throw new Error(`Replacement reviewer was not authorized after restart: ${replacementQueue.status}`);
      const csrfDenied = await fetch(`http://127.0.0.1:${apiPort}/api/v1/pos/setup/product-master/requests/${productRequest.id}/decision`, { method: "POST", headers: { cookie: [...reviewer2Cookies].map(([k, v]) => `${k}=${v}`).join("; "), origin: `http://127.0.0.1:${apiPort}`, "x-csrf-token": "invalid", "content-type": "application/json" }, body: JSON.stringify({ status: "APPROVED", reason: "csrf test" }) }); if (csrfDenied.status !== 403) throw new Error(`Invalid CSRF was not rejected during rotation test: ${csrfDenied.status}`);
      console.log("REVIEWER_ROTATION_PASS: missing allowlist denied, Reviewer A revoked after restart, Reviewer B authorized after restart, CSRF enforced");
    }
    console.log("AUTH_ACCEPTANCE_PASS: Company A/B MFA sessions, authorized reviewer queue, tenant isolation and unauthorized reviewer denial");
    throw new Error("__AUTH_ACCEPTANCE_DONE__");
  }
  cookies.clear(); for (const [key, value] of requesterCookies) cookies.set(key, value);
  const roles = await request("security/roles");
  const role = roles.find((item) => item.code === "native-test-admin");
  if (!role) throw new Error("Native role not found");
  const approval = await request("security/approvals", { method: "POST", body: JSON.stringify({ action: "security.role.assign", targetId: staff.id, branchId: branch.id, roleId: role.id, expiresAt: null }) });
  if (!approval.id) throw new Error("Approval request did not return an id");
  cookies.clear(); for (const [key, value] of requesterCookies) cookies.set(key, value);
  const selfDecision = await fetch(`http://127.0.0.1:${apiPort}/api/v1/security/approvals/${approval.id}/decision`, { method: "POST", headers: { "content-type": "application/json", cookie: cookieHeader(), origin: `http://127.0.0.1:${apiPort}`, "x-csrf-token": cookies.get("retail_csrf") }, body: JSON.stringify({ approve: true }) });
  if (selfDecision.status !== 403) throw new Error(`Self-approval was not rejected: ${selfDecision.status}`);
  cookies.clear(); for (const [key, value] of approverCookies) cookies.set(key, value);
  const decision = await request(`security/approvals/${approval.id}/decision`, { method: "POST", body: JSON.stringify({ approve: true }) });
  if (decision.status && decision.status !== "approved") throw new Error(`Approval decision was not approved: ${JSON.stringify(decision)}`);
  cookies.clear(); for (const [key, value] of requesterCookies) cookies.set(key, value);
  await request(`security/users/${staff.id}/roles`, { method: "POST", body: JSON.stringify({ roleId: role.id, branchId: branch.id, expiresAt: null, approvalId: approval.id }) });
  const approvalDb = new Client({ connectionString: env.DATABASE_URL }); await approvalDb.connect();
  const approvalRow = await approvalDb.query('SELECT requester_id AS "requesterId", approver_id AS "approverId", action, target_id AS "targetId", status FROM identity.approvals WHERE id=$1', [approval.id]);
  const assignmentRow = await approvalDb.query('SELECT user_id AS "userId", role_id AS "roleId", branch_id AS "branchId" FROM identity.user_role_assignments WHERE user_id=$1 AND role_id=$2 AND branch_id=$3 AND revoked_at IS NULL', [staff.id, role.id, branch.id]);
  const auditRow = await approvalDb.query('SELECT count(*)::int AS count FROM identity.audit_records WHERE organization_id=(SELECT id FROM public."Organization" WHERE code=$1) AND approval_id=$2 AND action IN (\'security.approval.requested\',\'security.approval.approved\',\'security.role.assigned\')', [org, approval.id]); await approvalDb.end();
  const a = approvalRow.rows[0];
  if (!a || a.requesterId !== fixture.requester.userId || a.approverId !== fixture.approver.userId || a.requesterId === a.approverId || a.action !== "security.role.assign" || a.targetId !== staff.id || a.status !== "consumed") throw new Error(`Approval PostgreSQL assertion failed: ${JSON.stringify(a)}`);
  if (assignmentRow.rows[0]?.userId !== staff.id || assignmentRow.rows[0]?.roleId !== role.id || assignmentRow.rows[0]?.branchId !== branch.id) throw new Error(`Assignment PostgreSQL assertion failed: ${JSON.stringify(assignmentRow.rows)}`);
  if ((auditRow.rows[0]?.count ?? 0) < 2) throw new Error(`Approval audit assertion failed: ${JSON.stringify(auditRow.rows)}`);
  // Stage 6: category and product.
  const categoryCode = `CAT-${randomUUID().slice(0, 8)}`;
  const category = await request("pos/setup/categories", { method: "POST", body: JSON.stringify({ code: categoryCode, name: "Native Acceptance Category", parentId: null, active: true }) });
  if (!category.id) throw new Error("Category creation did not return an id");
  const categoryDb = new Client({ connectionString: env.DATABASE_URL }); await categoryDb.connect();
  const categoryRow = await categoryDb.query('SELECT id,code,organization_id AS "organizationId" FROM retail.categories WHERE id=$1 AND organization_id=(SELECT id FROM public."Organization" WHERE code=$2)', [category.id, org]); await categoryDb.end();
  if (categoryRow.rows[0]?.id !== category.id || categoryRow.rows[0]?.code !== categoryCode) throw new Error(`Category PostgreSQL assertion failed: ${JSON.stringify(categoryRow.rows)}`);
  const duplicateCategory = await fetch(`http://127.0.0.1:${apiPort}/api/v1/pos/setup/categories`, { method: "POST", headers: { "content-type": "application/json", cookie: cookieHeader(), origin: `http://127.0.0.1:${apiPort}`, "x-csrf-token": cookies.get("retail_csrf") }, body: JSON.stringify({ code: categoryCode, name: "Duplicate", parentId: null, active: true }) });
  if (![400, 409].includes(duplicateCategory.status)) throw new Error(`Duplicate category request was not rejected: ${duplicateCategory.status}`);
  const sku = `NATIVE-${randomUUID().slice(0, 8)}`;
  const testBarcode = `NATIVE${randomUUID().slice(0, 8)}`;
  const product = await request("pos/setup/products", { method: "POST", body: JSON.stringify({ sku, name: "Native Acceptance Product", unit: "each", plu: null, categoryId: category.id, barcodes: [testBarcode] }) });
  if (!product.id) throw new Error("Product creation did not return an id");
  const productDb = new Client({ connectionString: env.DATABASE_URL }); await productDb.connect();
  const productRow = await productDb.query('SELECT id,sku,category_id AS "categoryId",organization_id AS "organizationId" FROM retail.products WHERE id=$1 AND organization_id=(SELECT id FROM public."Organization" WHERE code=$2)', [product.id, org]); await productDb.end();
  if (productRow.rows[0]?.id !== product.id || productRow.rows[0]?.sku !== sku || productRow.rows[0]?.categoryId !== category.id) throw new Error(`Product PostgreSQL assertion failed: ${JSON.stringify(productRow.rows)}`);
  const duplicateProduct = await fetch(`http://127.0.0.1:${apiPort}/api/v1/pos/setup/products`, { method: "POST", headers: { "content-type": "application/json", cookie: cookieHeader(), origin: `http://127.0.0.1:${apiPort}`, "x-csrf-token": cookies.get("retail_csrf") }, body: JSON.stringify({ sku, name: "Duplicate", unit: "each", plu: null, barcodes: [] }) });
  if (![400, 409].includes(duplicateProduct.status)) throw new Error(`Duplicate SKU request was not rejected: ${duplicateProduct.status}`);
  // Stage 7: branch price/tax configuration.
  await request("pos/setup/prices", { method: "POST", body: JSON.stringify({ branchId: branch.id, productId: product.id, price: "100.00", taxBps: 0, taxInclusive: false }) });
  const priceDb = new Client({ connectionString: env.DATABASE_URL }); await priceDb.connect();
  const priceRow = await priceDb.query('SELECT price::text,tax_bps AS "taxBps",tax_inclusive AS "taxInclusive" FROM retail.prices WHERE branch_id=$1 AND product_id=$2', [branch.id, product.id]); await priceDb.end();
  if (Number(priceRow.rows[0]?.price) !== 100 || priceRow.rows[0]?.taxBps !== 0 || priceRow.rows[0]?.taxInclusive !== false) throw new Error(`Price PostgreSQL assertion failed: ${JSON.stringify(priceRow.rows)}`);
  // Stage 8: supplier-linked GRN, independent approval and real inventory receipt.
  if (process.env.FINANCIAL_ADVANCED === "1") {
    const mappings = [];
    for (const role of ["cash", "cash_clearing", "card", "qr", "revenue", "output_tax", "input_tax", "inventory", "cogs", "grni", "payable", "supplier_settlement", "variance", "transfer_clearing"]) {
      const category = role === "revenue" ? "revenue" : ["cogs", "variance"].includes(role) ? "expense" : ["output_tax", "grni", "payable"].includes(role) ? "liability" : "asset";
      const control = ["cash", "cash_clearing", "supplier_settlement"].includes(role) ? "cash" : role === "inventory" ? "inventory" : role === "payable" ? "payable" : ["output_tax", "input_tax"].includes(role) ? "tax" : "none";
      const account = await request("finance/commands/account", { method: "POST", body: JSON.stringify({ sourceEvent: randomUUID(), branchId: branch.id, code: role, name: `Acceptance ${role}`, category, control }) });
      mappings.push({ role, accountId: account.id });
    }
    const year = new Date().getUTCFullYear();
    await request("finance/commands/period", { method: "POST", body: JSON.stringify({ sourceEvent: randomUUID(), branchId: branch.id, name: "Acceptance period", startsOn: `${year}-01-01`, endsOn: `${year}-12-31` }) });
    await request("finance/commands/profile", { method: "POST", body: JSON.stringify({ sourceEvent: randomUUID(), branchId: branch.id, enabled: true, startsAt: new Date(Date.now() - 86400000).toISOString(), mappings }) });
  }
  const supplier = await request("procurement/commands/supplier", { method: "POST", body: JSON.stringify({ sourceEvent: randomUUID(), branchId: branch.id, code: `SUP-${randomUUID().slice(0, 8)}`, name: "Native Supplier", address: "Test address", taxReference: "TEST", paymentDays: 30, active: true }) });
  const grn = await request("inventory/grns", { method: "POST", body: JSON.stringify({ branchId: branch.id, supplierReference: supplier.id, sourceEvent: randomUUID(), lines: [{ productId: product.id, quantity: "5", unit: "each", unitCost: "50.00" }] }) });
  if (!grn.id) throw new Error("GRN creation did not return an id");
  const requesterAfterGrn = new Map(cookies);
  cookies.clear(); for (const [key, value] of approverCookies) cookies.set(key, value);
  await request(`inventory/grns/${grn.id}/approve`, { method: "POST", body: JSON.stringify({ sourceEvent: randomUUID() }) });
  cookies.clear(); for (const [key, value] of requesterAfterGrn) cookies.set(key, value);
  const bin = await request("inventory/bins", { method: "POST", body: JSON.stringify({ branchId: branch.id, code: "NATIVE-BIN", name: "Native Sellable Bin", kind: "sellable", sourceEvent: randomUUID() }) });
  const grnDetails = await request(`inventory/grns/${grn.id}`);
  const lineId = grnDetails.lines?.[0]?.id;
  if (!lineId) throw new Error("GRN line was not persisted");
  const receiptEvent = randomUUID();
  const receipt = await request(`inventory/grns/${grn.id}/receive`, { method: "POST", body: JSON.stringify({ sourceEvent: receiptEvent, items: [{ lineId, quantity: "5", lotCode: `LOT-${randomUUID().slice(0, 8)}`, expiresOn: null, binId: bin.id }] }) });
  if (!receipt.id || receipt.state !== "received") throw new Error(`GRN receipt did not complete: ${JSON.stringify(receipt)}`);
  const inventoryDb = new Client({ connectionString: env.DATABASE_URL }); await inventoryDb.connect();
  const stockRow = await inventoryDb.query('SELECT quantity::text FROM retail.stock WHERE branch_id=$1 AND product_id=$2', [branch.id, product.id]);
  const movementRow = await inventoryDb.query('SELECT count(*)::int AS count FROM inventory.movements WHERE branch_id=$1 AND product_id=$2 AND kind=\'grn\'', [branch.id, product.id]); await inventoryDb.end();
  if (Number(stockRow.rows[0]?.quantity) !== 5 || (movementRow.rows[0]?.count ?? 0) < 1) throw new Error(`Inventory PostgreSQL assertion failed: stock=${JSON.stringify(stockRow.rows)} movements=${JSON.stringify(movementRow.rows)}`);
  // Products are inactive in every branch by default; activate this test product before POS checkout.
  await request(`pos/setup/branches/${branch.id}/catalog`, { method: "POST", body: JSON.stringify({ productId: product.id, active: true }) });
  // Replaying the same source event must not create another receipt/movement.
  const duplicateReceipt = await fetch(`http://127.0.0.1:${apiPort}/api/v1/inventory/grns/${grn.id}/receive`, { method: "POST", headers: { "content-type": "application/json", cookie: cookieHeader(), origin: `http://127.0.0.1:${apiPort}`, "x-csrf-token": cookies.get("retail_csrf") }, body: JSON.stringify({ sourceEvent: receiptEvent, items: [{ lineId, quantity: "5", lotCode: "duplicate", expiresOn: null, binId: bin.id }] }) });
  if ([200, 201].includes(duplicateReceipt.status)) throw new Error(`Duplicate GRN receipt was accepted: ${duplicateReceipt.status}`);
  console.log("STAGE 8 PASS: supplier, GRN approval, receipt, stock movement and on-hand assertions");
  // Stage 9: open a real cashier shift on the paired terminal.
  const shift = await request("pos/shifts", { method: "POST", body: JSON.stringify({ terminalId: terminal.id, openingFloat: "100.00", idempotencyKey: randomUUID() }) });
  if (!shift.id) throw new Error("Shift opening did not return an id");
  const duplicateShift = await fetch(`http://127.0.0.1:${apiPort}/api/v1/pos/shifts`, { method: "POST", headers: { "content-type": "application/json", cookie: cookieHeader(), origin: `http://127.0.0.1:${apiPort}`, "x-csrf-token": cookies.get("retail_csrf") }, body: JSON.stringify({ terminalId: terminal.id, openingFloat: "100.00", idempotencyKey: randomUUID() }) });
  if (![400, 409].includes(duplicateShift.status)) throw new Error(`Duplicate shift was not rejected: ${duplicateShift.status}`);
  console.log("STAGE 9 PASS: shift opened and duplicate active shift rejected");
  if (process.env.OFFLINE_CONFLICT_UI === "1") {
    // Seed only the conflict-workbench fixture; all queue reads and supervisor
    // decisions below still travel through the running API and real browser.
    const conflictId = randomUUID(), retryConflictId = randomUUID(), escalationConflictId = randomUUID();
    const conflictDb = new Client({ connectionString: env.DATABASE_URL }); await conflictDb.connect();
    try {
      // This cashier is intentionally scoped to branch A for the cross-branch
      // authorization assertion. It retains cashier-level read but no void grant.
      await conflictDb.query("UPDATE identity.user_role_assignments SET branch_id=$2 WHERE user_id=$1 AND organization_id=$3 AND branch_id IS NULL AND revoked_at IS NULL", [fixture.cashier.userId, branch.id, me.organizationId]);
      for (const [saleId, code, error] of [[conflictId,"INVENTORY_STOCK_UNAVAILABLE","Browser acceptance conflict fixture"],[retryConflictId,"INVENTORY_STOCK_UNAVAILABLE","Retry after verified replenishment fixture"],[escalationConflictId,"SYNC_POLICY_CONFLICT","Escalation workflow fixture"]]) {
        const payload = JSON.stringify({ saleId, idempotencyKey: saleId, terminalId: terminal.id, shiftId: shift.id, snapshotVersion: "fixture-signed-snapshot", snapshotHash: "a".repeat(64), lines: [{ productId: product.id, quantity: "1.000" }] });
        const payloadHash = createHash("sha256").update(payload, "utf8").digest("hex");
        await conflictDb.query("INSERT INTO branch_sync.offline_conflicts(sale_id,organization_id,branch_id,terminal_id,cashier_id,shift_id,sale_created_at,payload_text,payload_hash,error_code,last_error,retry_attempts) VALUES($1,$2,$3,$4,$5,$6,now(),$7,$8,$9,$10,1)", [saleId, me.organizationId, branch.id, terminal.id, fixture.cashier.userId, shift.id, payload, payloadHash, code, error]);
        await conflictDb.query("INSERT INTO branch_sync.offline_conflict_events(id,conflict_sale_id,organization_id,branch_id,actor_id,action,reason,payload_hash,request_id) VALUES($1,$2,$3,$4,$5,'REPORTED','Disposable browser workbench fixture',$6,$7)", [randomUUID(), saleId, me.organizationId, branch.id, fixture.cashier.userId, payloadHash, randomUUID()]);
      }
    } finally { await conflictDb.end(); }
    process.env.AUTH_POS_CONFLICT_ID = conflictId; process.env.AUTH_POS_CONFLICT_RETRY_ID = retryConflictId; process.env.AUTH_POS_CONFLICT_ESCALATE_ID = escalationConflictId; process.env.AUTH_POS_CONFLICT_BRANCH = branch.id;
  }
  if (process.env.AUTH_POS_SMOKE === "1") { await runBrowserSmoke(); throw new Error("__AUTH_ACCEPTANCE_DONE__"); }
  // Stage 10: quote and complete a cash sale using the real checkout service.
  const quote = await request("pos/quotes", { method: "POST", body: JSON.stringify({ terminalId: terminal.id, shiftId: shift.id, heldId: null, customerId: null, coupon: "", redeemPoints: "0", lines: [{ productId: product.id, quantity: "1", discountBps: 0 }] }) });
  const sale = await request("pos/checkout", { method: "POST", body: JSON.stringify({ quoteId: quote.id, tenders: [{ method: "cash", amount: Number(quote.total).toFixed(2) }], idempotencyKey: randomUUID() }) });
  if (!sale.id || !sale.receiptNumber) throw new Error(`Cash sale did not complete: ${JSON.stringify(sale)}`);
  const saleDb = new Client({ connectionString: env.DATABASE_URL }); await saleDb.connect();
  const saleRow = await saleDb.query('SELECT total::text,cash_applied::text FROM retail.sales WHERE id=$1 AND branch_id=$2', [sale.id, branch.id]);
  const stockAfterSale = await saleDb.query('SELECT quantity::text FROM retail.stock WHERE branch_id=$1 AND product_id=$2', [branch.id, product.id]); await saleDb.end();
  if (Number(saleRow.rows[0]?.total) !== Number(quote.total) || Number(stockAfterSale.rows[0]?.quantity) !== 4) throw new Error(`Sale PostgreSQL assertion failed: sale=${JSON.stringify(saleRow.rows)} stock=${JSON.stringify(stockAfterSale.rows)}`);
  console.log("STAGE 10 PASS: cash sale, receipt, sale persistence and stock deduction");
  // Stage 11: refund with independent approval.
  const saleLineDb = new Client({ connectionString: env.DATABASE_URL }); await saleLineDb.connect();
  const saleLine = await saleLineDb.query('SELECT id FROM retail.sale_lines WHERE sale_id=$1 LIMIT 1', [sale.id]); await saleLineDb.end();
  const refundQuote = await request("pos/refunds/quotes", { method: "POST", body: JSON.stringify({ saleId: sale.id, terminalId: terminal.id, shiftId: shift.id, items: [{ lineId: saleLine.rows[0]?.id, quantity: "1" }], reason: "Native acceptance refund", restock: true }) });
  const refundApproval = await request("pos/approvals", { method: "POST", body: JSON.stringify({ quoteId: refundQuote.id, kind: "refund" }) });
  cookies.clear(); for (const [key, value] of approverCookies) cookies.set(key, value);
  await request(`security/approvals/${refundApproval.id}/decision`, { method: "POST", body: JSON.stringify({ approve: true }) });
  cookies.clear(); for (const [key, value] of requesterAfterGrn) cookies.set(key, value);
  const refund = await request("pos/refunds", { method: "POST", body: JSON.stringify({ quoteId: refundQuote.id, approvalId: refundApproval.id, idempotencyKey: randomUUID() }) });
  if (!refund.id) throw new Error("Refund did not return an id");
  const refundDb = new Client({ connectionString: env.DATABASE_URL }); await refundDb.connect();
  const refundRow = await refundDb.query('SELECT sale_id AS "saleId",amount::text FROM retail.refunds WHERE id=$1', [refund.id]);
  const stockAfterRefund = await refundDb.query('SELECT quantity::text FROM retail.stock WHERE branch_id=$1 AND product_id=$2', [branch.id, product.id]); await refundDb.end();
  if (refundRow.rows[0]?.saleId !== sale.id || Number(stockAfterRefund.rows[0]?.quantity) !== 5) throw new Error(`Refund PostgreSQL assertion failed: refund=${JSON.stringify(refundRow.rows)} stock=${JSON.stringify(stockAfterRefund.rows)}`);
  console.log("STAGE 11 PASS: independently approved refund, sale linkage and stock restock");
  // Stage 12: close and reconcile the real shift.
  const reconciliation = await request(`pos/shifts/${shift.id}/reconciliation`);
  const close = await request(`pos/shifts/${shift.id}/close`, { method: "POST", body: JSON.stringify({ countedCash: Number(reconciliation.expectedCash).toFixed(2), reason: "Native acceptance close", idempotencyKey: randomUUID() }) });
  if (close.id !== shift.id || Number(close.variance) !== 0) throw new Error(`Shift close assertion failed: ${JSON.stringify(close)}`);
  const closeDb = new Client({ connectionString: env.DATABASE_URL }); await closeDb.connect();
  const closedRow = await closeDb.query('SELECT closed_at IS NOT NULL AS closed,expected_cash::text,counted_cash::text,variance::text FROM retail.shifts WHERE id=$1', [shift.id]); await closeDb.end();
  if (!closedRow.rows[0]?.closed || Number(closedRow.rows[0]?.variance) !== 0) throw new Error(`Shift PostgreSQL assertion failed: ${JSON.stringify(closedRow.rows)}`);
  console.log("STAGE 12 PASS: shift close and zero-variance reconciliation");
  // Stage 13: real inventory/finance/audit report endpoints plus database reconciliation.
  const inventoryReport = await request(`inventory/reports?branchId=${branch.id}&type=valuation&days=30`);
  const financeReport = await request(`finance/reports/valuation-reconciliation?branchId=${branch.id}&from=2000-01-01&to=2100-01-01`);
  const auditReport = await request("security/audit?limit=100&offset=0");
  const reportDb = new Client({ connectionString: env.DATABASE_URL }); await reportDb.connect();
  const totalsDb = await reportDb.query('SELECT COALESCE((SELECT sum(total) FROM retail.sales WHERE branch_id=$1),0)::text AS sales,COALESCE((SELECT sum(r.amount) FROM retail.refunds r JOIN retail.sales s ON s.id=r.sale_id WHERE s.branch_id=$1),0)::text AS refunds,COALESCE((SELECT sum(quantity) FROM retail.stock WHERE branch_id=$1),0)::text AS stock', [branch.id]); await reportDb.end();
  if (!inventoryReport || !financeReport || !auditReport || Number(totalsDb.rows[0]?.sales) <= 0 || Number(totalsDb.rows[0]?.refunds) <= 0 || Number(totalsDb.rows[0]?.stock) !== 5) throw new Error(`Report reconciliation assertion failed: totals=${JSON.stringify(totalsDb.rows)} finance=${JSON.stringify(financeReport)}`);
  console.log("STAGE 13 PASS: inventory, finance valuation, audit APIs and PostgreSQL totals reconciled");
  console.log("STAGE 5 PASS: approval, assignment and audit PostgreSQL assertions");
  console.log("STAGE 6 PASS: category/product persistence, relationship, and duplicate rejection");
  console.log("STAGE 7 PASS: branch price/tax persistence");
  console.log("STAGES 9-10 PASS: shift opening and cash sale verified");
  cookies.clear(); for (const [key, value] of requesterCookies) cookies.set(key, value);
  const readiness = await request("security/readiness");
  if (!readiness.checks.find((check) => check.id === "branches")?.complete) throw new Error("Readiness did not reflect persisted branch");
  const denied = await fetch(`http://127.0.0.1:${apiPort}/api/v1/security/branches`, { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${apiPort}`, "x-csrf-token": "invalid" }, body: JSON.stringify({ code: "DENIED", name: "Denied", timezone: "Asia/Colombo", active: true }) });
  if (denied.status !== 403) throw new Error(`Invalid CSRF request was not denied: ${denied.status}`);
  console.log("PASS: native bootstrap, authentication, branch persistence, readiness and database assertion");
} catch (error) {
  if (error instanceof Error && error.message === "__AUTH_ACCEPTANCE_DONE__") process.exitCode = 0;
  else { console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
} finally {
  stopApi();
  try { cleanupServices(compose, env, root); } catch (error) { console.error(error.message); }
  rmSync(work, { recursive: true, force: true });
}
