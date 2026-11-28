import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
test("Admin branch form saves through real API and survives refresh", async ({ page }) => {
  test.skip(process.env.UI_AUDIT !== "1");
  const url = new URL(process.env.AUTH_POS_URL!); url.port = String(Number(url.port) + 1);
  await page.goto(new URL("/setup", url).href);
  await page.getByLabel("Branch code", { exact: true }).fill("UIBRANCH");
  await page.getByLabel("Branch name", { exact: true }).fill("Browser Created Branch");
  const saved = page.waitForResponse(r => r.url().endsWith("/security/branches") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Save and continue", exact: true }).click();
  expect((await saved).status()).toBe(201);
  await page.reload();
  await expect(page.locator("body")).toContainText("Browser Created Branch");
});
test("real cash sale, independent partial refunds and shift reconciliation", async ({ page, browser }, info) => {
  test.setTimeout(180000);
  test.skip(process.env.UI_AUDIT !== "1");
  const postApi = async (path: string, data: unknown) => {
    const csrf = (await page.context().cookies()).find(cookie => cookie.name === "retail_csrf");
    return page.request.post(`${process.env.AUTH_POS_API}/api/v1/${path}`, { headers: { origin: new URL(process.env.AUTH_POS_URL!).origin, "x-csrf-token": csrf?.value ?? "" }, data });
  };
  await page.goto("/");
  const terminal = page.getByLabel("TERMINAL", { exact: true });
  await expect(terminal).toContainText("POS01");
  await terminal.selectOption({ label: "Native Acceptance Branch / POS01" });
  const scan = page.getByLabel("Barcode or PLU");
  await expect(scan).toBeEnabled();
  await scan.fill(process.env.AUTH_POS_BARCODE!);
  await scan.press("Enter");
  await expect(page.locator(".basket-line")).toContainText("Native Acceptance Product");
  await page.getByLabel("Increase Native Acceptance Product", { exact: true }).click();
  await expect(page.locator(".grand-total")).toContainText("200.00");
  await page.getByRole("button", { name: /Take payment/ }).click();
  const payment = page.getByRole("dialog", { name: "Take payment", exact: true });
  await payment.getByLabel("Cash received · LKR").fill("300");
  const response = page.waitForResponse(r => r.url().includes("/pos/checkout") && r.request().method() === "POST");
  await payment.getByRole("button", { name: "Complete sale", exact: true }).click();
  const saleResponse = await response;
  expect(saleResponse.ok()).toBeTruthy();
  const sale = await saleResponse.json();
  await expect(page.getByRole("dialog", { name: "Receipt", exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("real-receipt.png"), fullPage: true });
  await page.getByRole("dialog", { name: "Receipt", exact: true }).getByRole("button", { name: "New sale", exact: true }).click();
  const supervisor = await browser.newContext({ storageState: process.env.AUTH_POS_SUPERVISOR_STATE });
  try {
    const approvalPage = await supervisor.newPage();
    const admin = new URL(process.env.AUTH_POS_URL!); admin.port = String(Number(admin.port) + 1);
    for (let part = 0; part < 2; part++) {
      await page.getByRole("button", { name: "Refund / exchange", exact: true }).click();
      const refund = page.getByRole("dialog", { name: "Refund & exchange", exact: true });
      await refund.getByLabel("Original receipt / sale ID").fill(sale.id);
      await refund.getByRole("button", { name: "Load original sale" }).click();
      await refund.getByLabel("Return quantity for Native Acceptance Product").fill("1");
      await refund.getByLabel("Return reason", { exact: true }).fill(`Browser partial return ${part + 1}`);
      await refund.getByLabel("Restock resellable items").check();
      await refund.getByRole("button", { name: "Validate refundable quantities" }).click();
      await refund.getByRole("button", { name: "Request a different supervisor" }).click();
      await expect(refund.getByLabel("Return approval ID")).not.toHaveValue("");
      const approvalId = await refund.getByLabel("Return approval ID").inputValue();
      await approvalPage.goto(new URL("/approvals", admin).href);
      const row = approvalPage.getByRole("listitem").filter({ hasText: approvalId });
      const approved = approvalPage.waitForResponse(r => r.url().includes(`/${approvalId}/decision`) && r.request().method() === "POST");
      await row.getByRole("button", { name: "Approve", exact: true }).click();
      expect((await approved).ok()).toBeTruthy();
      const committed = page.waitForResponse(r => r.url().endsWith("/pos/refunds") && r.request().method() === "POST");
      await refund.getByRole("button", { name: "Commit cash refund" }).click();
      const committedResponse = await committed;
      expect(committedResponse.ok()).toBeTruthy();
      const committedRefund = await committedResponse.json();
      const submitted = committedResponse.request().postDataJSON();
      const replay = await postApi("pos/refunds", submitted);
      expect(replay.ok()).toBeTruthy();
      expect((await replay.json()).id).toBe(committedRefund.id);
      const duplicate = await postApi("pos/refunds", { ...submitted, idempotencyKey: randomUUID() });
      expect([400, 409]).toContain(duplicate.status());
      await expect(refund).toBeHidden();
    }
  } finally { await supervisor.close(); }
  await page.getByRole("button", { name: "Refund / exchange", exact: true }).click();
  const excessDialog = page.getByRole("dialog", { name: "Refund & exchange", exact: true });
  await excessDialog.getByLabel("Original receipt / sale ID").fill(sale.id);
  await excessDialog.getByRole("button", { name: "Load original sale" }).click();
  await excessDialog.getByLabel("Return quantity for Native Acceptance Product").fill("1");
  await excessDialog.getByLabel("Return reason", { exact: true }).fill("Excess return must be rejected");
  const excessResponse = page.waitForResponse(r => r.url().endsWith("/pos/refunds/quotes") && r.request().method() === "POST");
  await excessDialog.getByRole("button", { name: "Validate refundable quantities" }).click();
  expect([400, 409]).toContain((await excessResponse).status());
  await excessDialog.getByRole("button", { name: "Close dialog", exact: true }).click();
  await page.getByRole("button", { name: "Close shift", exact: true }).click();
  await page.getByLabel("Counted cash · LKR").fill("100");
  await page.getByLabel("Closing note / variance explanation").fill("Two partial returns, zero variance");
  const closed = page.waitForResponse(r => r.url().endsWith("/close") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Close and record reconciliation" }).click();
  expect((await closed).ok()).toBeTruthy();
  await expect(page.getByText(/Shift closed\. Expected/)).toContainText("variance");
});

test("authenticated Admin and Warehouse navigation", async ({ page }, info) => {
  test.skip(process.env.UI_AUDIT !== "1");
  test.setTimeout(180000);
  const base = new URL(process.env.AUTH_POS_URL!);
  for (const [offset, routes] of [[1, ["/setup", "/users", "/devices", "/roles", "/audit"]], [2, ["/"]]] as const) {
    const url = new URL(base); url.port = String(Number(base.port) + offset);
    for (const route of routes) {
      await page.goto(new URL(route, url).href);
      await expect(page.getByText("Checking session…", { exact: true })).toBeHidden({ timeout: 20000 });
      await expect(page).not.toHaveURL(/login/);
      if (route === "/audit") {
        await expect(page.getByRole("table", { name: "Organization audit events" })).toBeVisible();
        await expect(page.getByRole("columnheader", { name: "Action", exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "Verify audit chain" })).toBeVisible();
      }
      await page.screenshot({ path: info.outputPath(`${offset}-${route.replaceAll("/", "_")}.png`), fullPage: true });
      console.log("ROUTE_RESULT", JSON.stringify({ route, offset, text: (await page.locator("body").innerText()).slice(0, 1800) }));
    }
  }
});
