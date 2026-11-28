import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
test("procurement lists and disputed invoice matching preserve visible evidence", async ({
  page,
}) => {
  const branch = randomUUID(),
    supplier = randomUUID(),
    document = randomUUID();
  let state = "draft",
    matches = 0;
  const apiOrigin = process.env.PLAYWRIGHT_API_ORIGIN ?? "http://localhost:3100";
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const detail = () => ({
    id: document,
    kind: "invoice",
    state,
    reference: "INV-BROWSER-FIXTURE",
    branch_id: branch,
    supplier_id: supplier,
    parent_id: randomUUID(),
    total: "100.0000",
    created_by: randomUUID(),
    lines: [],
    decisions: [],
    events: [],
    files: [],
    matches:
      state === "disputed"
        ? [
            {
              matched: false,
              evidence: [{ quantityOk: false, priceOk: true }],
              created_at: new Date().toISOString(),
            },
          ]
        : [],
  });
  await page.route(`${apiOrigin}/api/v1/**`, async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname.replace("/api/v1/", ""),
      headers = {
        "access-control-allow-origin":
          req.headers().origin ?? "http://127.0.0.1:5174",
        "access-control-allow-credentials": "true",
        "access-control-allow-headers": "content-type,x-csrf-token",
        "access-control-allow-methods": "GET,POST,OPTIONS",
      },
      reply = (json: unknown) => route.fulfill({ headers, json });
    if (req.method() === "OPTIONS")
      return route.fulfill({ headers, status: 204 });
    if (path === "auth/csrf") return reply({ csrfToken: "isolated-fixture" });
    if (path === "auth/me")
      return reply({
        userId: randomUUID(),
        organizationId: randomUUID(),
        sessionId: randomUUID(),
        deviceId: randomUUID(),
        branchId: branch,
        terminalId: null,
        permissions: [
          "purchases.read",
          "finance.read",
          "finance.post",
          "reports.read",
        ],
        globalPermissions: [],
        mfaVerified: false,
        mfaRequired: false,
        stepUpAt: null,
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        displayName: "Procurement browser fixture",
      });
    if (path === "health/ready")
      return reply({
        status: "ok",
        dependencies: { postgres: true, redis: true },
      });
    if (path === "inventory/branches")
      return reply([
        {
          id: branch,
          code: "TEST",
          name: "Fixture procurement branch",
          isWarehouse: false,
          pickingPolicy: "FEFO",
        },
      ]);
    if (
      path === "inventory/products" ||
      path === "inventory/bins" ||
      path === "procurement/notifications"
    )
      return reply([]);
    if (path === "procurement/list/suppliers")
      return reply({
        items: [
          {
            id: supplier,
            code: "SUP-TEST",
            name: "Browser contract supplier",
            payment_days: 30,
            active: true,
          },
        ],
        total: 1,
      });
    if (path === "procurement/list/documents")
      return reply({
        items: [
          {
            id: document,
            reference: "INV-BROWSER-FIXTURE",
            supplier: "Browser contract supplier",
            state,
            total: "100.0000",
          },
        ],
        total: 1,
      });
    if (path === "procurement/documents/" + document) return reply(detail());
    if (path === "procurement/documents/" + document + "/match") {
      matches++;
      expect(req.postDataJSON().sourceEvent).toMatch(/^[a-f\d-]{36}$/);
      await new Promise((resolve) => setTimeout(resolve, 250));
      state = "disputed";
      return reply({ id: document, state, matched: false });
    }
    return route.fulfill({
      headers,
      status: 503,
      json: { code: "UNCONFIGURED_UI_FIXTURE" },
    });
  });
  await page.goto("http://127.0.0.1:5174");
  await page
    .getByRole("button", { name: "Purchasing & suppliers", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Purchasing operations" }),
  ).toBeVisible();
  await expect(
    page.getByText("Browser contract supplier", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Documents", exact: true }).click();
  await page.getByLabel("Document kind").selectOption("invoice");
  await expect(
    page.getByText("INV-BROWSER-FIXTURE", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Run three-way matching" }).dblclick();
  await expect(page.getByRole("dialog")).toContainText("disputed");
  expect(matches).toBe(1);
  await expect(page.getByRole("dialog")).toContainText("quantityOk");
  await expect(
    page.getByRole("button", { name: "Post verified document" }),
  ).toHaveCount(0);
  await page.screenshot({
    path: "test-results/procurement-workbench.png",
    fullPage: true,
  });
  expect(errors).toEqual([]);
});
