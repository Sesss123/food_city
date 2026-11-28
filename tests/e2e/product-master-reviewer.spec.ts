import { test, expect } from "@playwright/test";

test.describe("product master reviewer surface", () => {
  test("unauthenticated users cannot reach the reviewer queue", async ({ page }) => {
    await page.goto("http://127.0.0.1:5174");
    await expect(page.getByRole("heading", { name: /sign in|login/i })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Platform product review" })).toHaveCount(0);
  });
});
