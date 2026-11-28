import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const root = process.cwd();
const stateDir = join(process.env.LOCALAPPDATA || join(homedir(), ".local", "share"), "RetailNex", "ClientDemo");
const envPath = join(stateDir, "runtime.env");
const composeFile = join(root, "infrastructure", "demo.compose.yaml");
const project = "retailnex-client-demo";

function parseEnv(text) {
  return Object.fromEntries(text.split(/\r?\n/).filter((line) => line && !line.startsWith("#")).map((line) => {
    const separator = line.indexOf("=");
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
}

if (!existsSync(envPath)) throw new Error("The isolated demo runtime.env file is missing. Run pnpm demo:start to initialize the demo first.");

const env = parseEnv(readFileSync(envPath, "utf8"));
if (env.POSTGRES_USER !== "retail_demo" || env.POSTGRES_DB !== "retail_demo") {
  throw new Error("Refusing database credential recovery: runtime configuration is not the isolated retail_demo database.");
}
if (!/^[a-f0-9]{64}$/i.test(env.POSTGRES_PASSWORD || "")) {
  throw new Error("Refusing database credential recovery: the demo password is not in the expected generated-key format.");
}

for (const stateName of ["runtime-state.json", "remote-runtime-state.json"]) {
  const path = join(stateDir, stateName);
  if (!existsSync(path)) continue;
  try {
    const state = JSON.parse(readFileSync(path, "utf8"));
    if ((state.processes || []).length) throw new Error(`Stop the active demo profile before recovery: ${stateName}.`);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Stop the active demo profile")) throw error;
    throw new Error(`Cannot safely inspect demo process ownership state (${stateName}); recovery was not attempted.`);
  }
}

function runCompose(args, input) {
  const result = spawnSync("docker", ["compose", "-p", project, "--env-file", envPath, "-f", composeFile, ...args], {
    cwd: root,
    env: process.env,
    encoding: "utf8",
    input,
    timeout: 60_000,
    windowsHide: true,
  });
  const output = `${result.stdout || ""}${result.stderr || ""}`.replaceAll(env.POSTGRES_PASSWORD, "[redacted]").trim();
  if (result.status !== 0) throw new Error(`Disposable demo PostgreSQL command failed (${result.status ?? "signal"}). ${output.slice(-1200)}`);
  return result.stdout.trim();
}

runCompose(["up", "-d", "--wait", "postgres"]);
const portOutput = runCompose(["port", "postgres", "5432"]);
const portMatch = portOutput.match(/:(\d+)$/);
if (!portMatch) throw new Error("Could not determine the isolated demo PostgreSQL port.");

const require = createRequire(join(root, "apps", "api", "package.json"));
const { Client } = require("pg");
async function passwordWorks(password) {
  const client = new Client({ host: "127.0.0.1", port: Number(portMatch[1]), user: env.POSTGRES_USER, password, database: env.POSTGRES_DB, connectionTimeoutMillis: 2500 });
  try {
    await client.connect();
    const result = await client.query("SELECT current_database() AS database, current_user AS role");
    return result.rows[0]?.database === "retail_demo" && result.rows[0]?.role === "retail_demo";
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (await passwordWorks(env.POSTGRES_PASSWORD)) {
  console.log("Demo PostgreSQL credentials already match. No database change was made.");
  process.exit(0);
}

const localIdentity = runCompose(["exec", "-T", "--user", "postgres", "postgres", "psql", "-U", "retail_demo", "-d", "retail_demo", "-v", "ON_ERROR_STOP=1", "-Atc", "SELECT current_database() || ':' || current_user"]);
if (localIdentity !== "retail_demo:retail_demo") {
  throw new Error("The container-local database identity did not match the isolated demo role/database. No credential change was made.");
}

// The generated demo password is validated as 64 hex characters above, so it
// is safe to pass as SQL on stdin without placing it in process arguments.
runCompose(["exec", "-T", "--user", "postgres", "postgres", "psql", "-U", "retail_demo", "-d", "retail_demo", "-v", "ON_ERROR_STOP=1"], `ALTER ROLE retail_demo WITH PASSWORD '${env.POSTGRES_PASSWORD}';\n`);
if (!await passwordWorks(env.POSTGRES_PASSWORD)) throw new Error("PostgreSQL did not accept the configured demo credential after recovery; the data volume remains intact.");

try { chmodSync(envPath, 0o600); } catch { /* Windows uses the current user's LocalAppData ACL. */ }
console.log("Recovered authentication for the isolated demo database. No tables, rows, or volumes were deleted.");
