import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "tests/e2e",
  outputDir: "test-results/fixtures",
  webServer: [5173, 5174, 5175].map((port, index) => ({
    command: `pnpm --filter @retail/${["pos-web", "admin-web", "warehouse-web"][index]} dev`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: !process.env.CI,
  })),
  use: {
    headless: true,
    ...(process.env.PLAYWRIGHT_CHANNEL
      ? { channel: process.env.PLAYWRIGHT_CHANNEL }
      : {}),
  },
});
