import { test, expect } from "@playwright/test";

test("authenticated dashboard visual audit", async ({ page }, testInfo) => {
  test.skip(process.env.UI_AUDIT !== "1", "Explicit sandbox UI audit only");
  test.setTimeout(180000);
  const base = new URL(process.env.AUTH_POS_URL!);
  const issues: unknown[] = [];
  page.on("pageerror", error => issues.push({ type: "pageerror", message: error.message }));
  for (const [index, app] of ["POS", "Admin", "Warehouse"].entries()) {
    const url = new URL(base); url.port = String(Number(base.port) + index);
    for (const width of [1366, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(url.href, { waitUntil: "domcontentloaded" });
      await expect(page.getByText("Checking session…", { exact: true })).toBeHidden({ timeout: 20000 });
      await expect(page).not.toHaveURL(/login/);
      await page.screenshot({ path: testInfo.outputPath(`${app}-${width}.png`), fullPage: true });
      const result = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth > innerWidth, text: document.body.innerText.slice(0, 3500) }));
      console.log("UI_AUDIT", JSON.stringify({ app, width, ...result }));
    }
  }
  console.log("UI_ERRORS", JSON.stringify(issues));
});
