/* global fetch, AbortSignal */
import process from "node:process";
import console from "node:console";
import { setTimeout } from "node:timers";
import { spawnSync } from "node:child_process";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";

export function runCommand(command, args, env, cwd) {
  const result = spawnSync(command, args, { cwd, env: { ...process.env, ...env }, stdio: "inherit", shell: process.platform === "win32" && (command === "pnpm" || /\.(cmd|bat)$/i.test(command)) });
  if (result.status !== 0) throw new Error(`${command} failed (${result.status ?? "signal"})`);
}
export function startServices(compose, env, cwd) {
  try {
    runCommand("docker", ["compose", ...compose, "up", "-d", "--wait", "postgres", "redis"], env, cwd);
  } catch (error) {
    // Capture service diagnostics before the runner's finally block removes its
    // disposable project. Compose health errors alone hide the failing check.
    const diagnostics = spawnSync("docker", ["compose", ...compose, "ps", "--all"], { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
    const logs = spawnSync("docker", ["compose", ...compose, "logs", "--no-color", "--tail=80", "postgres", "redis"], { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
    let detail = [diagnostics.stdout, diagnostics.stderr, logs.stdout, logs.stderr].filter(Boolean).join("\n");
    for (const secret of [env.POSTGRES_PASSWORD, env.REDIS_PASSWORD]) if (secret) detail = detail.replaceAll(secret, "[redacted]");
    throw new Error(`${error instanceof Error ? error.message : "Disposable services failed to start"}${detail ? `\nDisposable service diagnostics:\n${detail}` : ""}`, { cause: error });
  }
  const port = (service, internal) => {
    const result = spawnSync("docker", ["compose", ...compose, "port", service, String(internal)], { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
    const match = result.stdout?.trim().match(/:(\d+)$/);
    if (result.status !== 0 || !match) throw new Error(`Disposable ${service} port discovery failed`);
    return match[1];
  };
  return { postgres: port("postgres", 5432), redis: port("redis", 6379) };
}
export function migrateDatabase(env, cwd) { runCommand("pnpm", ["db:migrate"], env, cwd); }
export function cleanupServices(compose, env, cwd) { runCommand("docker", ["compose", ...compose, "down", "-v", "--remove-orphans"], env, cwd); }
export async function startApiProcess(env, cwd) {
  const require = createRequire(join(cwd, "apps/api/package.json"));
  const child = spawn(process.execPath, [require.resolve("tsx/cli"), "src/main.ts"], { cwd: join(cwd, "apps/api"), env: { ...process.env, ...env }, stdio: "inherit", windowsHide: true });
  child.on("error", error => console.error("Disposable API process error:", error.code ?? error.name));
  const exited = new Promise((_, reject) => {
    child.once("exit", (code, signal) => reject(new Error(`Disposable API exited before readiness (code=${code ?? "none"}, signal=${signal ?? "none"})`)));
    child.once("error", error => reject(new Error(`Disposable API could not start (${error.code ?? error.name})`)));
  });
  try {
    await Promise.race([waitForReady(`http://127.0.0.1:${env.PORT}/api/v1/health/live`, 180), exited]);
    if (child.exitCode !== null) throw new Error(`Disposable API exited: ${child.exitCode}`);
    return child;
  }
  catch (error) { stopOwnedProcess(child); throw error; }
}

export async function waitForReady(url, attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    try { if ((await fetch(url, { signal: AbortSignal.timeout(2000) })).ok) return; } catch { /* startup */ }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(`Service readiness timed out: ${url}`);
}

export function stopOwnedProcess(child) {
  if (!child) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
  else child.kill("SIGTERM");
}
