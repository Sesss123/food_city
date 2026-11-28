import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, openSync, closeSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import net from "node:net";
import { reconcileDemoPostgresCredential } from "./lib/demo-postgres-credentials.mjs";

const root = process.cwd();
const stateDir = join(process.env.LOCALAPPDATA || join(homedir(), ".local", "share"), "RetailNex", "ClientDemo");
const baseEnvPath = join(stateDir, "runtime.env");
const envPath = join(stateDir, "remote-runtime.env");
const demoStatePath = join(stateDir, "runtime-state.json");
const statePath = join(stateDir, "remote-runtime-state.json");
const composeFile = join(root, "infrastructure", "demo.compose.yaml");
const project = "retailnex-client-demo";
const command = process.argv[2] || "start";
mkdirSync(stateDir, { recursive: true });

function parseEnv(text) {
  return Object.fromEntries(text.split(/\r?\n/).filter((line) => line && !line.startsWith("#")).map((line) => {
    const index = line.indexOf("="); return [line.slice(0, index), line.slice(index + 1)];
  }));
}
function writeEnv(path, env) {
  writeFileSync(path, Object.entries(env).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${String(value).replaceAll("\\", "\\\\").replaceAll("\n", "\\n")}`).join("\n") + "\n", { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* Windows inherits the current user's LocalAppData ACL. */ }
}
function run(executable, args, env, options = {}) {
  const result = spawnSync(executable, args, { cwd: root, env: { ...process.env, ...env }, encoding: "utf8", shell: process.platform === "win32" && /\.cmd$/i.test(executable), ...options });
  if (result.status !== 0) throw new Error(`${executable} ${args.join(" ")} failed (${result.status ?? "signal"})${result.stderr ? `\n${result.stderr.slice(-2500)}` : ""}`);
  if (result.stdout?.trim()) console.log(result.stdout.trim());
  return result.stdout?.trim() ?? "";
}
function compose(env, args) { return run("docker", ["compose", "-p", project, "--env-file", baseEnvPath, "-f", composeFile, ...args], env); }
function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer(); server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { const address = server.address(); if (!address || typeof address === "string") return reject(new Error("Could not reserve local port")); const port = address.port; server.close((error) => error ? reject(error) : resolve(port)); });
  });
}
async function waitReady(url, attempts = 45) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { const response = await fetch(url, { signal: AbortSignal.timeout(1500) }); if (response.ok) return response; } catch { /* service is starting */ }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Remote demo readiness timed out: ${url}`);
}
function startChild(name, args, cwd, env) {
  const logPath = join(stateDir, `remote-${name}.log`);
  const logFd = openSync(logPath, "a");
  let child;
  try { child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, detached: true, windowsHide: true, stdio: ["ignore", logFd, logFd] }); }
  finally { closeSync(logFd); }
  child.unref();
  return { pid: child.pid, name, logPath, commandLineMarkers: args, workingDirectory: cwd };
}
function matchesOwned(entry) {
  if (!Number.isInteger(entry.pid) || entry.pid < 1) return false;
  if (process.platform === "win32") {
    const encoded = Buffer.from(JSON.stringify(entry.commandLineMarkers)).toString("base64");
    const script = `$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${entry.pid}' -ErrorAction SilentlyContinue; $m=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))); if ($p -and (($m | Where-Object { -not $p.CommandLine.Contains($_) }).Count -eq 0)) { exit 0 } else { exit 1 }`;
    return spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore" }).status === 0;
  }
  try { const args = readFileSync(`/proc/${entry.pid}/cmdline`, "utf8").replaceAll("\0", " "); return entry.commandLineMarkers.every((marker) => args.includes(marker)) && args.includes(entry.workingDirectory.replaceAll("\\", "/")); } catch { return false; }
}
function stopOwned(entry) {
  if (!matchesOwned(entry)) { console.warn(`Skipped PID ${entry.pid}: it is no longer the recorded remote ${entry.name} process.`); return; }
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(entry.pid), "/T", "/F"], { stdio: "ignore" });
  else { try { process.kill(-entry.pid, "SIGTERM"); } catch { /* already stopped */ } }
}
function getPublishedPort(output, name) {
  const match = output.match(/:(\d+)$/);
  if (!match) throw new Error(`Could not determine the loopback ${name} port`);
  return match[1];
}
async function migrationsAreCurrent(databaseUrl) {
  const { Client } = createRequire(join(root, "apps", "api", "package.json"))("pg");
  const client = new Client({ connectionString: databaseUrl });
  try {
    await client.connect();
    const { rows } = await client.query("SELECT migration_name, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back FROM public._prisma_migrations ORDER BY migration_name");
    const applied = rows.filter((row) => row.finished && !row.rolled_back).map((row) => row.migration_name).sort();
    const expected = readdirSync(join(root, "database", "migrations"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    return rows.length === expected.length && rows.every((row) => row.finished && !row.rolled_back) && applied.length === expected.length && applied.every((name, index) => name === expected[index]);
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (command === "status") {
  if (!existsSync(statePath)) { console.log("Remote local profile is not started."); process.exitCode = 1; }
  else {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    const checks = await Promise.all(Object.entries(state.urls).map(async ([name, url]) => {
      const probeUrl = name === "API" ? `${url}/api/v1/health/ready` : url;
      try { const response = await fetch(probeUrl, { redirect: "manual", signal: AbortSignal.timeout(3000) }); return `${name}: HTTP ${response.status} ${probeUrl}`; }
      catch { return `${name}: unavailable ${url}`; }
    }));
    console.log(checks.join("\n"));
    process.exitCode = checks.every((line) => line.includes("HTTP 200") || line.includes("HTTP 302") || line.includes("HTTP 308")) ? 0 : 1;
  }
} else if (command === "stop") {
  if (!existsSync(statePath)) { console.log("Remote local profile is not running."); process.exitCode = 0; }
  else {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    for (const processEntry of state.processes ?? []) stopOwned(processEntry);
    writeFileSync(statePath, JSON.stringify({ ...state, processes: [], stoppedAt: new Date().toISOString() }, null, 2));
    console.log("Remote API and local proxy stopped. Demo database containers and volumes were left untouched.");
  }
} else {
  if (command !== "start") throw new Error("Usage: pnpm demo:remote [start|status|stop]");
  if (!existsSync(baseEnvPath)) throw new Error("Run pnpm demo:start once to provision the isolated demo DB and secrets.");
  if (existsSync(statePath) && JSON.parse(readFileSync(statePath, "utf8")).processes?.length) throw new Error("Remote local profile already appears active; run pnpm demo:remote status or stop first.");
  if (existsSync(demoStatePath) && JSON.parse(readFileSync(demoStatePath, "utf8")).processes?.length) throw new Error("Stop the local development demo first with pnpm demo:stop. Its isolated data volume will be preserved.");

  let processes = [];
  try {
    let env = parseEnv(readFileSync(baseEnvPath, "utf8"));
    compose(env, ["up", "-d", "--wait"]);
    const dbPort = getPublishedPort(compose(env, ["port", "postgres", "5432"]), "PostgreSQL");
    const redisPort = getPublishedPort(compose(env, ["port", "redis", "6379"]), "Redis");
    const databaseCredential = await reconcileDemoPostgresCredential({ root, stateDir, envPath: baseEnvPath, env, port: dbPort, writeEnv: (values) => writeEnv(baseEnvPath, values) });
    if (databaseCredential.recovered) console.log("Recovered the existing demo database credential from a protected local backup; demo data was preserved.");
    env.DATABASE_URL = `postgresql://retail_demo:${env.POSTGRES_PASSWORD}@127.0.0.1:${dbPort}/retail_demo?schema=public`;
    env.REDIS_URL = `redis://:${env.REDIS_PASSWORD}@127.0.0.1:${redisPort}`;
    env.HOST = "127.0.0.1";
    env.DEMO_MODE = "true";
    env.MFA_ENABLED = "false";
    env.PORT = String(await allocatePort());
    env.NODE_ENV = "development"; // Only schema/migration/provisioning commands use this mode.
    env.TRUST_PROXY = "false";
    env.CORS_ORIGINS = "http://localhost";
    env.PUBLIC_APP_URL = "http://localhost";
    writeEnv(baseEnvPath, env);
    const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    run(pnpm, ["db:generate"], env);
    if (await migrationsAreCurrent(env.DATABASE_URL)) console.log("Demo database migrations are current; skipping redundant migration-engine startup.");
    else run(pnpm, ["db:migrate"], env);
    run(pnpm, ["--filter", "@retail/validation", "build"], env);
    run(pnpm, ["--filter", "@retail/api", "exec", "tsx", "../../scripts/demo-provision.ts"], env);

    const proxyPort = await allocatePort();
    const localOrigin = `http://localhost:${proxyPort}`;
    const publicOrigin = process.env.REMOTE_PUBLIC_ORIGIN || "";
    if (publicOrigin && (new URL(publicOrigin).protocol !== "https:" || new URL(publicOrigin).origin !== publicOrigin || new URL(publicOrigin).pathname !== "/")) throw new Error("REMOTE_PUBLIC_ORIGIN must be a single exact HTTPS origin");
    const apiEnv = {
      ...env,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      TRUST_PROXY: "true",
      PORT: String(await allocatePort()),
      CORS_ORIGINS: [localOrigin, ...(publicOrigin ? [publicOrigin] : [])].join(","),
      PUBLIC_APP_URL: publicOrigin || "https://localhost",
    };
    writeEnv(envPath, apiEnv);
    const viteBase = { ...process.env, ...env, VITE_API_URL: "" };
    delete viteBase.NODE_ENV;
    run(pnpm, ["--filter", "@retail/api...", "build"], apiEnv);
    // Build shared UI dependencies once, then build each app directly so its
    // VITE_REMOTE_BASE_PATH cannot be lost while pnpm expands a dependency
    // selector. Verify the emitted HTML before starting the local proxy.
    run(pnpm, ["--filter", "@retail/ui...", "build"], viteBase);
    for (const [app, basePath] of [["admin-web", "/admin/"], ["pos-web", "/pos/"], ["warehouse-web", "/warehouse/"]]) {
      const buildEnv = { ...viteBase, VITE_REMOTE_BASE_PATH: basePath };
      run(pnpm, ["--filter", `@retail/${app}`, "build"], buildEnv);
      const html = readFileSync(join(root, "apps", app, "dist", "index.html"), "utf8");
      if (!html.includes(`${basePath}assets/`)) throw new Error(`Remote asset base path was not applied for ${app}`);
    }

    processes.push(startChild("api", [join(root, "apps", "api", "dist", "main.js")], join(root, "apps", "api"), apiEnv));
    await waitReady(`http://127.0.0.1:${apiEnv.PORT}/api/v1/health/ready`);
    const proxyEnv = {
      REMOTE_PROXY_PORT: String(proxyPort), REMOTE_API_PORT: apiEnv.PORT,
      REMOTE_LOCAL_ORIGIN: localOrigin, REMOTE_PUBLIC_ORIGIN: publicOrigin,
      REMOTE_ADMIN_DIST: join(root, "apps", "admin-web", "dist"),
      REMOTE_POS_DIST: join(root, "apps", "pos-web", "dist"),
      REMOTE_WAREHOUSE_DIST: join(root, "apps", "warehouse-web", "dist"),
    };
    processes.push(startChild("proxy", [join(root, "scripts", "demo-remote-proxy.mjs")], root, proxyEnv));
    const urls = { home: `${localOrigin}/`, "admin-web": `${localOrigin}/admin/`, "pos-web": `${localOrigin}/pos/`, "warehouse-web": `${localOrigin}/warehouse/`, API: localOrigin };
    await Promise.all([waitReady(`${localOrigin}/healthz`), waitReady(urls["admin-web"]), waitReady(urls["pos-web"]), waitReady(urls["warehouse-web"]), waitReady(`${localOrigin}/api/v1/health/ready`)]);
    const state = { urls, publicOrigin: publicOrigin || undefined, processes, runtimeEnvPath: envPath, credentialsPath: join(stateDir, "demo-credentials.json"), database: "isolated retail_demo only", startedAt: new Date().toISOString() };
    writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
    try { chmodSync(statePath, 0o600); } catch { /* Windows applies the current user's LocalAppData ACL. */ }
    console.log("Local remote-serving profile is ready. No Cloudflare process or public tunnel was started.");
    console.log(`Reverse proxy: ${localOrigin}`);
    console.log(`Admin: ${urls["admin-web"]}`);
    console.log(`POS: ${urls["pos-web"]}`);
    console.log(`Warehouse: ${urls["warehouse-web"]}`);
    console.log(`API readiness: ${localOrigin}/api/v1/health/ready`);
    console.log(`Stop with: pnpm demo:remote stop. Then pnpm demo:stop stops the private database containers.`);
  } catch (error) {
    for (const processEntry of processes) stopOwned(processEntry);
    if (error instanceof Error) console.error(error.message);
    process.exitCode = 1;
  }
}
