import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "tests/e2e-auth",
  workers: 1,
  outputDir: process.env.AUTH_POS_ARTIFACTS ?? "test-results/auth-pos",
  use: { baseURL: process.env.AUTH_POS_URL, storageState: process.env.AUTH_POS_STATE, trace: "retain-on-failure", screenshot: "only-on-failure", channel: process.env.PLAYWRIGHT_CHANNEL || "msedge" },
});
