import { defineConfig } from "@playwright/test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const statePath = process.env.RETAILNEX_REMOTE_STATE_PATH ?? join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), "RetailNex", "ClientDemo", "remote-runtime-state.json");
const state = JSON.parse(readFileSync(statePath, "utf8")) as { urls: Record<string, string>; processes: Array<{ pid: number }>; runtimeEnvPath: string; credentialsPath: string };
if (!state.processes?.length) throw new Error("Local remote profile is not recorded as running; run pnpm demo:remote start first");
process.env.RETAILNEX_DEMO_STATE_PATH = statePath;
process.env.RETAILNEX_DEMO_CREDENTIALS_PATH = state.credentialsPath;
process.env.RETAILNEX_DEMO_RUNTIME_ENV = state.runtimeEnvPath;
process.env.RETAILNEX_REMOTE_TEST = "true";

export default defineConfig({
  testDir: "./tests/e2e-demo",
  outputDir: join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), "RetailNex", "ClientDemo", "remote-playwright-results"),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: "list",
  use: { channel: "chrome", headless: true, trace: "retain-on-failure", screenshot: "only-on-failure", actionTimeout: 20_000 },
});
