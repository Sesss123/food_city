import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test, expect } from "@playwright/test";

test("tax, approved discount, full refund and nonzero closing variance", async ({ page, browser }) => {
  test.skip(process.env.FINANCIAL_ADVANCED !== "1");
  test.setTimeout(180000);
  await page.goto("/");
  const post = async (path: string, body: unknown) => {
    const tokenResponse = await page.request.get(`${process.env.AUTH_POS_API}/api/v1/auth/csrf`);
    const { csrfToken } = await tokenResponse.json();
    return page.request.post(`${process.env.AUTH_POS_API}/api/v1/${path}`, { headers: { origin: new URL(process.env.AUTH_POS_URL!).origin, "x-csrf-token": csrfToken }, data: body });
  };
  const terminals = await (await page.request.get(`${process.env.AUTH_POS_API}/api/v1/pos/terminals`)).json();
  const terminal = terminals.find((item: { code: string }) => item.code === "POS01");
  const productId = process.env.AUTH_POS_PRODUCT_ID!;
  const price = await post("pos/setup/prices", { branchId: terminal.branchId, productId, price: "100.00", taxBps: 1000, taxInclusive: false });
  expect(price.ok()).toBeTruthy();
  await page.getByLabel("TERMINAL", { exact: true }).selectOption(terminal.id);
  await page.getByLabel("Opening float · LKR").fill("100");
  await page.getByRole("button", { name: "Open shift →", exact: true }).click();
  const scanner = page.getByLabel("Barcode or PLU");
  await expect(scanner).toBeEnabled(); await scanner.fill(process.env.AUTH_POS_BARCODE!); await scanner.press("Enter");
  await page.getByLabel("Discount for Native Acceptance Product", { exact: true }).fill("10");
  await expect(page.locator(".grand-total")).toContainText("99.00");
  const supervisor = await browser.newContext({ storageState: process.env.AUTH_POS_SUPERVISOR_STATE });
  const restricted = await browser.newContext({ storageState: process.env.AUTH_POS_RESTRICTED_STATE });
  const reviewer = await supervisor.newPage();
  const admin = new URL(process.env.AUTH_POS_URL!); admin.port = String(Number(admin.port) + 1);
  const approve = async (id: string) => {
    await reviewer.goto(new URL("/approvals", admin).href);
    const response = reviewer.waitForResponse(r => r.url().includes(`/${id}/decision`) && r.request().method() === "POST");
    await reviewer.getByRole("listitem").filter({ hasText: id }).getByRole("button", { name: "Approve", exact: true }).click();
    expect((await response).ok()).toBeTruthy();
  };
  try {
    await page.getByRole("button", { name: /Take payment/ }).click();
    const pay = page.getByRole("dialog", { name: "Take payment", exact: true });
    await pay.getByRole("button", { name: "Request supervisor", exact: true }).click();
    await expect(pay.getByLabel("Approval ID", { exact: true })).not.toHaveValue("");
    await approve(await pay.getByLabel("Approval ID", { exact: true }).inputValue());
    await pay.getByLabel("Cash received · LKR").fill("200");
    const completed = page.waitForResponse(r => r.url().endsWith("/pos/checkout") && r.request().method() === "POST");
    await pay.getByRole("button", { name: "Complete sale", exact: true }).click();
    const response = await completed; expect(response.ok()).toBeTruthy(); const sale = await response.json();
    expect(sale.total).toBe("99.0000"); expect(sale.tax).toBe("9.0000"); expect(sale.discount).toBe("10.0000"); expect(sale.change).toBe("101.0000");
    const csrf = await (await restricted.request.get(`${process.env.AUTH_POS_API}/api/v1/auth/csrf`)).json();
    const current = await (await page.request.get(`${process.env.AUTH_POS_API}/api/v1/pos/shifts/current?terminalId=${terminal.id}`)).json();
    const denied = await restricted.request.post(`${process.env.AUTH_POS_API}/api/v1/pos/refunds/quotes`, { headers: { origin: new URL(process.env.AUTH_POS_URL!).origin, "x-csrf-token": csrf.csrfToken }, data: { saleId: sale.id, terminalId: terminal.id, shiftId: current.id, items: [{ lineId: sale.lines[0].id, quantity: "1" }], reason: "Unauthorized return", restock: true } });
    expect(denied.status()).toBe(403);
    await page.getByRole("dialog", { name: "Receipt", exact: true }).getByRole("button", { name: "New sale", exact: true }).click();
    await page.getByRole("button", { name: "Refund / exchange", exact: true }).click();
    const refund = page.getByRole("dialog", { name: "Refund & exchange", exact: true });
    await refund.getByLabel("Original receipt / sale ID").fill(sale.id);
    await refund.getByRole("button", { name: "Load original sale" }).click();
    await refund.getByLabel("Return quantity for Native Acceptance Product").fill("1");
    await refund.getByLabel("Return reason", { exact: true }).fill("Full taxable return");
    await refund.getByLabel("Restock resellable items").check();
    await refund.getByRole("button", { name: "Validate refundable quantities" }).click();
    await refund.getByRole("button", { name: "Request a different supervisor" }).click();
    await expect(refund.getByLabel("Return approval ID")).not.toHaveValue("");
    const expiredId = await refund.getByLabel("Return approval ID").inputValue();
    await approve(expiredId);
    const databaseUrl = new URL(process.env.AUTH_POS_DATABASE_URL!);
    expect(databaseUrl.hostname).toBe("127.0.0.1"); expect(databaseUrl.pathname).toBe("/retail_test");
    const { Client } = createRequire(new URL("../../apps/api/package.json", import.meta.url))("pg");
    const db = new Client({ connectionString: databaseUrl.href }); await db.connect();
    try {
      // Fault injection changes only the test approval's expiry metadata, never a financial record.
      expect((await db.query("UPDATE identity.approvals SET expires_at=now()-interval '1 second' WHERE id=$1", [expiredId])).rowCount).toBe(1);
    } finally { await db.end(); }
    const expired = page.waitForResponse(r => r.url().endsWith("/pos/refunds") && r.request().method() === "POST");
    await refund.getByRole("button", { name: "Commit cash refund" }).click();
    expect((await expired).status()).toBe(403);
    await refund.getByRole("button", { name: "Request a different supervisor" }).click();
    await expect(refund.getByLabel("Return approval ID")).not.toHaveValue(expiredId);
    await approve(await refund.getByLabel("Return approval ID").inputValue());
    const returned = page.waitForResponse(r => r.url().endsWith("/pos/refunds") && r.request().method() === "POST");
    await refund.getByRole("button", { name: "Commit cash refund" }).click();
    expect((await returned).ok()).toBeTruthy(); await expect(refund).toBeHidden();
    // Reusing a consumed quote with a fresh key is forbidden, not another refund.
    const request = (await returned).request().postDataJSON();
    expect([400, 409]).toContain((await post("pos/refunds", { ...request, idempotencyKey: randomUUID() })).status());
    await page.getByRole("button", { name: "Close shift", exact: true }).click();
    await page.getByLabel("Counted cash · LKR").fill("95");
    await page.getByLabel("Closing note / variance explanation").fill("Known five rupee test shortage");
    const closed = page.waitForResponse(r => r.url().endsWith("/close") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Close and record reconciliation" }).click();
    const closeResponse = await closed; expect(closeResponse.ok()).toBeTruthy(); const shift = await closeResponse.json();
    expect(shift.expectedCash).toBe("100.0000"); expect(shift.countedCash).toBe("95.0000"); expect(shift.variance).toBe("-5.0000");
    const branches = await (await page.request.get(`${process.env.AUTH_POS_API}/api/v1/security/branches`)).json();
    const other = branches.find((branch: { code: string }) => branch.code === "UIBRANCH");
    const otherTerminalResponse = await post("security/terminals", { branchId: other.id, code: `CROSS-${randomUUID().slice(0, 6)}` });
    expect(otherTerminalResponse.ok()).toBeTruthy(); const otherTerminal = await otherTerminalResponse.json();
    const otherShiftResponse = await post("pos/shifts", { terminalId: otherTerminal.id, openingFloat: "100.00", idempotencyKey: randomUUID() });
    expect(otherShiftResponse.ok()).toBeTruthy(); const otherShift = await otherShiftResponse.json();
    const crossBranch = await post("pos/refunds/quotes", { saleId: sale.id, terminalId: otherTerminal.id, shiftId: otherShift.id, items: [{ lineId: sale.lines[0].id, quantity: "1" }], reason: "Cross branch return", restock: true });
    expect(crossBranch.status()).toBe(404);
    expect((await post(`pos/shifts/${otherShift.id}/close`, { countedCash: "100.00", reason: "Cross-branch negative fixture close", idempotencyKey: randomUUID() })).ok()).toBeTruthy();
  } finally { await supervisor.close(); await restricted.close(); }
});
