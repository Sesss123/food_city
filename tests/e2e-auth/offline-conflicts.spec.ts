import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";

test("authenticated supervisor reviews and resolves a retained offline conflict", async ({ browser }) => {
  test.skip(process.env.OFFLINE_CONFLICT_UI !== "1");
  test.setTimeout(120000);
  const api = process.env.AUTH_POS_API!;
  const saleId = process.env.AUTH_POS_CONFLICT_ID!;
  const retrySaleId = process.env.AUTH_POS_CONFLICT_RETRY_ID!;
  const escalateSaleId = process.env.AUTH_POS_CONFLICT_ESCALATE_ID!;
  const branchId = process.env.AUTH_POS_CONFLICT_BRANCH!;
  const otherBranchId = process.env.AUTH_POS_CONFLICT_OTHER_BRANCH!;
  const admin = new URL(process.env.AUTH_POS_URL!); admin.port = String(Number(admin.port) + 1);
  const context = await browser.newContext({ storageState: process.env.AUTH_POS_SUPERVISOR_STATE });
  const page = await context.newPage();
  try {
    await page.goto(new URL("/?module=offline", admin).href);
    await expect(page.getByRole("heading", { name: "Offline sale conflicts" })).toBeVisible();
    expect(branchId).toBeTruthy();
    await expect(page.getByRole("combobox", { name: "Branch", exact: true })).toHaveValue(branchId);
    const row = page.getByRole("row").filter({ hasText: saleId });
    await expect(row).toContainText("INVENTORY_STOCK_UNAVAILABLE");
    await row.getByRole("button", { name: "Review details" }).click();
    await expect(page.getByText("Valid", { exact: true })).toBeVisible();
    await expect(page.getByText("Browser acceptance conflict fixture")).toBeVisible();
    const reason = page.getByLabel("Decision reason (10–500 characters)");
    await reason.fill("Supervisor reviewed original retained sale payload");
    const reviewed = page.waitForResponse(response => response.url().includes(`/sync/offline/conflicts/${saleId}/decision`) && response.request().method() === "POST");
    await page.getByRole("button", { name: "Mark reviewed" }).click();
    expect((await reviewed).status()).toBe(201);
    await expect(page.getByText(/^Decision recorded:/)).toContainText("Decision recorded");
    await expect(page.getByText("REVIEWED", { exact: true })).toBeVisible();
    await reason.fill("Void synthetic unposted browser fixture after review");
    const voided = page.waitForResponse(response => response.url().includes(`/sync/offline/conflicts/${saleId}/decision`) && response.request().method() === "POST");
    await page.getByRole("button", { name: "Void unposted sale" }).click();
    expect((await voided).status()).toBe(201);
    await expect(page.getByText("Decision recorded: VOIDED.", { exact: true })).toBeVisible();
    await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("VOIDED");
    await expect(page.getByRole("row").filter({ hasText: saleId })).toBeVisible();

    // RETRY is a durable supervisor authorization after the service verifies
    // current sellable stock. The edge worker performs the actual repost later.
    await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("OPEN");
    const retryRow = page.getByRole("row").filter({ hasText: retrySaleId });
    await expect(retryRow).toContainText("Retry after verified replenishment fixture");
    await retryRow.getByRole("button", { name: "Review details" }).click();
    await expect(page.locator("article").getByText(retrySaleId, { exact: true })).toBeVisible();
    await expect(page.getByText("Branch sellable stock")).toBeVisible();
    await reason.fill("Supervisor verified replenished stock before retry");
    const retried = page.waitForResponse(response => response.url().includes(`/sync/offline/conflicts/${retrySaleId}/decision`) && response.request().method() === "POST");
    await page.getByRole("button", { name: "Retry after replenishment" }).click();
    expect((await retried).status()).toBe(201);
    await expect(page.getByText("Decision recorded: RETRY_REQUESTED.", { exact: true })).toBeVisible();
    await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("RETRY_REQUESTED");
    await expect(page.getByRole("row").filter({ hasText: retrySaleId })).toBeVisible();

    await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("OPEN");
    const escalateRow = page.getByRole("row").filter({ hasText: escalateSaleId });
    await expect(escalateRow).toContainText("SYNC_POLICY_CONFLICT");
    await escalateRow.getByRole("button", { name: "Review details" }).click();
    await expect(page.locator("article").getByText(escalateSaleId, { exact: true })).toBeVisible();
    await reason.fill("Escalate unresolved synchronization policy conflict");
    const escalated = page.waitForResponse(response => response.url().includes(`/sync/offline/conflicts/${escalateSaleId}/decision`) && response.request().method() === "POST");
    await page.getByRole("button", { name: "Escalate" }).click();
    expect((await escalated).status()).toBe(201);
    await expect(page.getByText("Decision recorded: ESCALATED.", { exact: true })).toBeVisible();
    await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("ESCALATED");
    await expect(page.getByRole("row").filter({ hasText: escalateSaleId })).toBeVisible();

    const { Client } = createRequire(new URL("../../apps/api/package.json", import.meta.url))("pg");
    const db = new Client({ connectionString: process.env.AUTH_POS_DATABASE_URL });
    await db.connect();
    let record: { status: string; events: number; sales: number; payments: number; deductions: number };
    let retryRecord: { status: string; events: number; sales: number; payments: number; deductions: number };
    let escalateRecord: { status: string; events: number; sales: number; payments: number; deductions: number };
    try {
      const sql = "SELECT c.status,(SELECT count(*)::int FROM branch_sync.offline_conflict_events e WHERE e.conflict_sale_id=c.sale_id) AS events,(SELECT count(*)::int FROM retail.sales s WHERE s.id=c.sale_id) AS sales,(SELECT count(*)::int FROM retail.tenders t WHERE t.sale_id=c.sale_id) AS payments,(SELECT count(*)::int FROM retail.stock_movements m WHERE m.reference_id=c.sale_id AND m.kind='sale') AS deductions FROM branch_sync.offline_conflicts c WHERE c.sale_id=$1";
      [record] = (await db.query(sql, [saleId])).rows;
      [retryRecord] = (await db.query(sql, [retrySaleId])).rows;
      [escalateRecord] = (await db.query(sql, [escalateSaleId])).rows;
      expect(record).toMatchObject({ status: "VOIDED", events: 3, sales: 0, payments: 0, deductions: 0 });
      expect(retryRecord).toMatchObject({ status: "RETRY_REQUESTED", events: 2, sales: 0, payments: 0, deductions: 0 });
      expect(escalateRecord).toMatchObject({ status: "ESCALATED", events: 2, sales: 0, payments: 0, deductions: 0 });
    } finally { await db.end(); }

    const restricted = await browser.newContext({ storageState: process.env.AUTH_POS_RESTRICTED_STATE });
    try {
      const csrfResponse = await restricted.request.get(`${api}/api/v1/auth/csrf`);
      const csrf = await csrfResponse.json() as { csrfToken: string };
      const denied = await restricted.request.post(`${api}/api/v1/sync/offline/conflicts/${saleId}/decision`, { headers: { origin: admin.origin, "x-csrf-token": csrf.csrfToken }, data: { action: "VOID", reason: "Cashier must not resolve supervisor conflicts" } });
      expect(denied.status()).toBe(403);
      const ownBranch = await restricted.request.get(`${api}/api/v1/sync/offline/conflicts?branchId=${branchId}`);
      expect(ownBranch.status()).toBe(200);
      const otherBranch = await restricted.request.get(`${api}/api/v1/sync/offline/conflicts?branchId=${otherBranchId}`);
      expect(otherBranch.status()).toBe(403);
      const unknownBranch = await restricted.request.get(`${api}/api/v1/sync/offline/conflicts?branchId=${randomUUID()}`);
      expect(unknownBranch.status()).toBe(404);
    } finally { await restricted.close(); }
    console.log("AUTHENTICATED_OFFLINE_CONFLICT_UI_PASS", JSON.stringify({ saleId, retrySaleId, escalateSaleId, browserDecisionStatuses: [201, 201, 201, 201], database: { void: record, retry: retryRecord, escalation: escalateRecord }, unauthorizedDecision: 403, branchIsolation: { own: 200, other: 403, unknown: 404 } }));
  } finally { await context.close(); }
});
