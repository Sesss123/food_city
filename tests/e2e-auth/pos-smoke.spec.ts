import { test, expect } from "@playwright/test";
test("real authenticated POS session and terminal", async ({ page }) => {
  await page.goto("/");
  await expect(page).not.toHaveURL(/login/);
  const response = await page.request.get(`${process.env.AUTH_POS_API}/api/v1/auth/me`);
  expect(response.status()).toBe(200);
  await expect(page.locator("select").first()).toContainText("Native Acceptance Branch");
  await expect(page.locator("body")).toContainText("POS01");
});
