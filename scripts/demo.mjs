import { randomBytes, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, openSync, closeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import net from "node:net";
import { reconcileDemoPostgresCredential } from "./lib/demo-postgres-credentials.mjs";

const root = process.cwd();
const stateDir = join(process.env.LOCALAPPDATA || join(homedir(), ".local", "share"), "RetailNex", "ClientDemo");
const envPath = join(stateDir, "runtime.env");
const statePath = join(stateDir, "runtime-state.json");
const credentialsPath = join(stateDir, "demo-credentials.json");
const remoteStatePath = join(stateDir, "remote-runtime-state.json");
const project = "retailnex-client-demo";
const composeFile = join(root, "infrastructure", "demo.compose.yaml");
const command = process.argv[2] || "start";
mkdirSync(stateDir, { recursive: true });

function parseEnv(contents) {
  return Object.fromEntries(contents.split(/\r?\n/).filter(line => line && !line.startsWith("#")).map(line => {
    const split = line.indexOf("="); return [line.slice(0, split), line.slice(split + 1)];
  }));
}
function quoteEnv(value) { return String(value).replaceAll("\\", "\\\\").replaceAll("\n", "\\n"); }
function writeEnv(env) {
  writeFileSync(envPath, Object.entries(env).map(([key, value]) => `${key}=${quoteEnv(value)}`).join("\n") + "\n", { mode: 0o600 });
  try { chmodSync(envPath, 0o600); } catch { /* Windows uses the LocalAppData ACL. */ }
}
function run(executable, args, env = process.env, options = {}) {
  const result = spawnSync(executable, args, { cwd: root, env: { ...process.env, ...env }, encoding: "utf8", shell: process.platform === "win32" && /\.cmd$/i.test(executable), ...options });
  if (result.status !== 0) throw new Error(`${executable} ${args.join(" ")} failed (${result.status ?? "signal"})${result.stderr ? `\n${result.stderr.slice(-2500)}` : ""}`);
  if (result.stdout?.trim()) console.log(result.stdout.trim());
  return result.stdout?.trim() ?? "";
}
function compose(env, args) { return run("docker", ["compose", "-p", project, "--env-file", envPath, "-f", composeFile, ...args], env); }
function allocatePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { const address = server.address(); if (!address || typeof address === "string") return reject(new Error("Unable to allocate local port")); const port = address.port; server.close(error => error ? reject(error) : resolve(port)); });
  });
}
async function waitReady(url, attempts = 45) {
  for (let i = 0; i < attempts; i++) {
    try { const response = await fetch(url, { signal: AbortSignal.timeout(1500) }); if (response.ok) return; } catch { /* service starting */ }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(`Readiness timed out: ${url}`);
}
function ensureSecrets() {
  let env = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
  const hex = () => randomBytes(32).toString("hex");
  env = {
    ...env,
    POSTGRES_PASSWORD: env.POSTGRES_PASSWORD || hex(),
    REDIS_PASSWORD: env.REDIS_PASSWORD || hex(),
    IDENTITY_CSRF_KEY: env.IDENTITY_CSRF_KEY || hex(),
    IDENTITY_MFA_KEY: env.IDENTITY_MFA_KEY || hex(),
    IDENTITY_AUDIT_KEY: env.IDENTITY_AUDIT_KEY || hex(),
    IDENTITY_CSRF_ACTIVE_KEY_ID: "legacy", IDENTITY_CSRF_KEYRING: "{}",
    IDENTITY_MFA_ACTIVE_KEY_ID: "legacy", IDENTITY_MFA_KEYRING: "{}",
    IDENTITY_AUDIT_ACTIVE_KEY_ID: "legacy", IDENTITY_AUDIT_KEYRING: "{}",
    POSTGRES_USER: "retail_demo", POSTGRES_DB: "retail_demo",
    HOST: "127.0.0.1",
    MFA_ENABLED: "false", NODE_ENV: "development", DEMO_MODE: "true",
    ENABLE_PAYMENTS: "false", ENABLE_HARDWARE: "false",
    IDENTITY_QUEUE_PREFIX: "retailnex-client-demo",
    DEMO_CREDENTIALS_FILE: credentialsPath,
  };
  for (const [kind, fileKey] of [["private", "OFFLINE_SIGNING_PRIVATE_KEY_FILE"], ["public", "OFFLINE_SIGNING_PUBLIC_KEY_FILE"]]) {
    const keyPath = join(stateDir, `offline-signing-${kind}.pem`);
    if (!existsSync(keyPath)) {
      const pair = generateKeyPairSync("ed25519", { privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
      writeFileSync(join(stateDir, "offline-signing-private.pem"), pair.privateKey, { mode: 0o600 });
      writeFileSync(join(stateDir, "offline-signing-public.pem"), pair.publicKey, { mode: 0o600 });
      break;
    }
  }
  env.OFFLINE_SIGNING_PRIVATE_KEY_FILE = join(stateDir, "offline-signing-private.pem");
  env.OFFLINE_SIGNING_PUBLIC_KEY_FILE = join(stateDir, "offline-signing-public.pem");
  env.OFFLINE_SIGNING_KEY_ID = "client-demo-1";
  return env;
}
function startChild(name, args, cwd, env) {
  const logPath = join(stateDir, `${name}.log`);
  const logFd = openSync(logPath, "a");
  let child;
  try { child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, detached: true, windowsHide: true, stdio: ["ignore", logFd, logFd] }); }
  finally { closeSync(logFd); }
  child.unref();
  return { pid: child.pid, name, logPath, commandLineMarkers: [args[0], ...args.slice(1).filter(argument => !argument.startsWith("--"))], workingDirectory: cwd };
}
function matchesOwnedProcess(entry) {
  if (!Number.isInteger(entry.pid) || entry.pid < 1) return false;
  if (process.platform === "win32") {
    const encoded = Buffer.from(JSON.stringify(entry.commandLineMarkers)).toString("base64");
    const script = `$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${entry.pid}' -ErrorAction SilentlyContinue; $m=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))); if ($p -and (($m | Where-Object { -not $p.CommandLine.Contains($_) }).Count -eq 0)) { exit 0 } else { exit 1 }`;
    return spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore" }).status === 0;
  }
  try {
    const args = readFileSync(`/proc/${entry.pid}/cmdline`, "utf8").replaceAll("\0", " ");
    return entry.commandLineMarkers.every(marker => args.includes(marker)) && args.includes(entry.workingDirectory.replaceAll("\\", "/"));
  } catch { return false; }
}
function stopOwnedProcess(entry) {
  if (!matchesOwnedProcess(entry)) { console.warn(`Skipped PID ${entry.pid}: it is no longer the recorded ${entry.name} process.`); return; }
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(entry.pid), "/T", "/F"], { stdio: "ignore" });
  else { try { process.kill(-entry.pid, "SIGTERM"); } catch { /* already exited */ } }
}

if (command === "status") {
  if (!existsSync(statePath)) { console.log("Demo is not running."); process.exitCode = 0; }
  else {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    const checks = await Promise.all(Object.entries(state.urls).map(async ([name, url]) => { try { const response = await fetch(name === "API" ? `${url}/api/v1/health/ready` : url); return `${name}: HTTP ${response.status} ${url}`; } catch { return `${name}: unavailable ${url}`; } }));
    console.log(checks.join("\n"));
    process.exitCode = checks.every(line => !line.includes("unavailable")) ? 0 : 1;
  }
} else if (command === "stop") {
  if (!existsSync(statePath)) { console.log("No recorded demo processes. Nothing to stop."); process.exit(0); }
  if (existsSync(remoteStatePath) && JSON.parse(readFileSync(remoteStatePath, "utf8")).processes?.length) throw new Error("Stop the remote-serving profile first with pnpm demo:remote stop.");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  for (const child of state.processes ?? []) stopOwnedProcess(child);
  const env = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
  compose(env, ["down"]); // Keeps only this demo project's volumes for a quick restart.
  writeFileSync(statePath, JSON.stringify({ ...state, processes: [], stoppedAt: new Date().toISOString() }, null, 2));
  console.log("Demo app processes stopped; only the dedicated client-demo Compose project was removed. Its demo volumes are preserved.");
  process.exit(0);
} else if (command === "seed") {
  if (!existsSync(envPath) || !existsSync(statePath)) throw new Error("Run pnpm demo:start before re-seeding the demo data");
  const env = parseEnv(readFileSync(envPath, "utf8"));
  const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  run(pnpm, ["--filter", "@retail/api", "exec", "tsx", "../../scripts/demo-provision.ts"], env);
} else {
if (command !== "start") throw new Error("Usage: node scripts/demo.mjs [start|status|seed|stop]");
if (existsSync(statePath)) {
  const existing = JSON.parse(readFileSync(statePath, "utf8"));
  if (existing.processes?.length) {
    console.log(`A demo session is already recorded. Run 'pnpm demo:status' or 'pnpm demo:stop' first. State: ${statePath}`);
    process.exit(1);
  }
}
if (existsSync(remoteStatePath) && JSON.parse(readFileSync(remoteStatePath, "utf8")).processes?.length)
  throw new Error("The local remote-serving profile is active. Run pnpm demo:remote stop before starting the development profile.");
let processes = [];
let env = ensureSecrets();
writeEnv(env);
try {
  compose(env, ["up", "-d", "--wait"]);
  const getPort = service => {
    const output = compose(env, ["port", service, service === "postgres" ? "5432" : "6379"]);
    const match = output.match(/:(\d+)$/); if (!match) throw new Error(`Cannot resolve published ${service} port`); return match[1];
  };
  const dbPort = getPort("postgres"), redisPort = getPort("redis");
  const databaseCredential = await reconcileDemoPostgresCredential({ root, stateDir, envPath, env, port: dbPort, writeEnv });
  if (databaseCredential.recovered) console.log("Recovered the existing demo database credential from a protected local backup; demo data was preserved.");
  env.DATABASE_URL = `postgresql://retail_demo:${env.POSTGRES_PASSWORD}@127.0.0.1:${dbPort}/retail_demo?schema=public`;
  env.REDIS_URL = `redis://:${env.REDIS_PASSWORD}@127.0.0.1:${redisPort}`;
  env.PORT = String(await allocatePort());
  const urls = { API: `http://127.0.0.1:${env.PORT}` };
  const packages = ["pos-web", "admin-web", "warehouse-web"];
  for (const app of packages) urls[app] = `http://127.0.0.1:${await allocatePort()}`;
  env.CORS_ORIGINS = [urls["pos-web"], urls["admin-web"], urls["warehouse-web"]].join(",");
  env.PUBLIC_APP_URL = urls["admin-web"];
  writeEnv(env);
  const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  run(pnpm, ["--filter", "@retail/validation", "build"], env);
  run(pnpm, ["db:generate"], env);
  run(pnpm, ["db:migrate"], env);
  run(pnpm, ["--filter", "@retail/api", "exec", "tsx", "../../scripts/demo-provision.ts"], env);

  const apiRequire = createRequire(join(root, "apps/api/package.json"));
  processes.push(startChild("api", [apiRequire.resolve("tsx/cli"), "src/main.ts"], join(root, "apps/api"), env));
  for (const app of packages) {
    const appDir = join(root, `apps/${app}`);
    const vite = join(appDir, "node_modules", "vite", "bin", "vite.js");
    if (!existsSync(vite)) throw new Error(`Vite CLI not found for ${app}`);
    processes.push(startChild(app, [vite, "--host", "127.0.0.1", "--port", new URL(urls[app]).port, "--strictPort"], appDir, { ...env, VITE_API_URL: urls.API }));
  }
  await waitReady(`${urls.API}/api/v1/health/ready`);
  for (const app of packages) await waitReady(urls[app]);
  const state = { project, urls, processes, logsDirectory: stateDir, credentialsPath, startedAt: new Date().toISOString() };
  writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
  try { chmodSync(statePath, 0o600); } catch { /* Windows uses the LocalAppData ACL. */ }
  console.log("RETAILNEX local client demo is ready.");
  console.log(`Admin: ${urls["admin-web"]}`);
  console.log(`POS: ${urls["pos-web"]}`);
  console.log(`Warehouse: ${urls["warehouse-web"]}`);
  console.log(`API readiness: ${urls.API}/api/v1/health/ready`);
  console.log(`Credentials (keep private): ${credentialsPath}`);
  console.log(`Runtime logs and state: ${stateDir}`);
  console.log("Stop with: pnpm demo:stop. The dedicated demo data volume is preserved.");
} catch (error) {
  for (const child of processes) stopOwnedProcess(child);
  try { compose(env, ["down"]); } catch { /* preserve original startup failure */ }
  if (error instanceof Error) console.error(error.message);
  process.exitCode = 1;
}
}
