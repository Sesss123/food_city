import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function parseEnvFile(path) {
  return Object.fromEntries(readFileSync(path, "utf8").split(/\r?\n/).filter((line) => line && !line.startsWith("#")).map((line) => {
    const separator = line.indexOf("=");
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
}

export async function firstAuthenticatedPostgresCandidate(candidates, authenticate) {
  for (const candidate of candidates) {
    if (candidate.password && await authenticate(candidate.password)) return candidate;
  }
  return undefined;
}

/**
 * Verifies demo PostgreSQL credentials against the live demo database. If the
 * current runtime file drifted from the persistent demo volume, this restores
 * only the matching password from a retained local runtime.env backup. It
 * never resets, drops, or rewrites the database volume.
 */
export async function reconcileDemoPostgresCredential({ root, stateDir, envPath, env, port, writeEnv }) {
  const require = createRequire(join(root, "apps", "api", "package.json"));
  const { Client } = require("pg");
  const backupNames = readdirSync(stateDir)
    .filter((name) => /^runtime\.env\.bak(?:[-.].*)?$/.test(name))
    .sort()
    .reverse();
  const files = [envPath, ...backupNames.map((name) => join(stateDir, name))];
  const candidates = [];
  const seen = new Set();

  for (const path of files) {
    try {
      const candidateEnv = path === envPath ? env : parseEnvFile(path);
      const password = candidateEnv.POSTGRES_PASSWORD;
      if (!password || seen.has(password)) continue;
      seen.add(password);
      candidates.push({ password, source: path === envPath ? "current" : "backup" });
    } catch {
      // Ignore unreadable or malformed historical backups; the active file is
      // still checked and a precise, non-secret error is returned if needed.
    }
  }

  let lastConnectionCode;
  const candidate = await firstAuthenticatedPostgresCandidate(candidates, async (password) => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const client = new Client({
        host: "127.0.0.1",
        port: Number(port),
        user: env.POSTGRES_USER || "retail_demo",
        password,
        database: env.POSTGRES_DB || "retail_demo",
        connectionTimeoutMillis: 1500,
      });
      try {
        await client.connect();
        await client.query("SELECT 1");
        return true;
      } catch (error) {
        lastConnectionCode = typeof error?.code === "string" ? error.code : "UNKNOWN";
        if (["28P01", "28000"].includes(lastConnectionCode)) return false;
        if (attempt < 7) await delay(500);
      } finally {
        await client.end().catch(() => undefined);
      }
    }
    return false;
  });

  if (!candidate) {
    const detail = lastConnectionCode && !["28P01", "28000"].includes(lastConnectionCode)
      ? ` PostgreSQL connection error code: ${lastConnectionCode}.`
      : " Current runtime credentials and retained runtime.env backups were rejected.";
    throw new Error(`Demo PostgreSQL authentication could not be verified.${detail} The demo volume was preserved; no database reset was attempted.`);
  }

  const recovered = env.POSTGRES_PASSWORD !== candidate.password;
  if (recovered) {
    env.POSTGRES_PASSWORD = candidate.password;
    writeEnv(env);
  }
  return { recovered, source: candidate.source };
}
