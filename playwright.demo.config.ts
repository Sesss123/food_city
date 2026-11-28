import { defineConfig } from "@playwright/test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const statePath = process.env.RETAILNEX_DEMO_STATE_PATH ?? join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), "RetailNex", "ClientDemo", "runtime-state.json");
const state = JSON.parse(readFileSync(statePath, "utf8")) as { urls: Record<string, string>; credentialsPath: string; processes: Array<{ pid: number }> };
if (!state.processes?.length) throw new Error("Demo processes are not recorded as running; run pnpm demo:start first");
process.env.RETAILNEX_DEMO_STATE_PATH = statePath;
process.env.RETAILNEX_DEMO_CREDENTIALS_PATH = state.credentialsPath;
process.env.RETAILNEX_DEMO_RUNTIME_ENV = join(dirname(statePath), "runtime.env");

export default defineConfig({
  testDir: "./tests/e2e-demo",
  outputDir: join(dirname(statePath), "playwright-results"),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: "list",
  use: {
    channel: "chrome",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    actionTimeout: 20_000,
  },
});
