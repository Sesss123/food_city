import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
test("warehouse dashboard, stock detail and movement recovery render against typed API contracts", async ({
  page,
}) => {
  const branch = randomUUID(),
    product = randomUUID(),
    position = randomUUID(),
    lot = randomUUID(),
    bin = randomUUID();
  const apiOrigin = process.env.PLAYWRIGHT_API_ORIGIN ?? "http://localhost:3100";
  const errors: string[] = [];
  let releaseHistory!: () => void;
  const historyReady = new Promise<void>((resolve) => { releaseHistory = resolve; });
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route(`${apiOrigin}/api/v1/**`, async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname.replace("/api/v1/", "");
    const headers = {
      "access-control-allow-origin":
        req.headers().origin ?? "http://127.0.0.1:5175",
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "content-type,x-csrf-token",
      "access-control-allow-methods": "GET,POST,OPTIONS",
    };
    const reply = (json: unknown) => route.fulfill({ headers, json });
    if (req.method() === "OPTIONS")
      return route.fulfill({ headers, status: 204 });
    if (path === "auth/csrf") return reply({ csrfToken: "ui-fixture" });
    if (path === "auth/me")
      return reply({
        organizationId: randomUUID(),
        userId: randomUUID(),
        sessionId: randomUUID(),
        deviceId: randomUUID(),
        branchId: branch,
        terminalId: null,
        permissions: ["inventory.read", "warehouse.read"],
        globalPermissions: [],
        mfaVerified: false,
        mfaRequired: false,
        stepUpAt: null,
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        displayName: "Warehouse browser fixture",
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
          name: "Fixture distribution site",
          isWarehouse: true,
          pickingPolicy: "FEFO",
        },
      ]);
    if (path === "inventory/bins")
      return reply([
        { id: bin, code: "SALES", name: "Sellable", kind: "sellable" },
      ]);
    if (path === "inventory/products")
      return reply([
        {
          id: product,
          sku: "TEST-LOT",
          name: "Browser contract product",
          unit: "each",
          expiryRequired: false,
        },
      ]);
    if (path === "inventory/dashboard")
      return reply({
        available: "12.000",
        physical: "12.000",
        reserved: "0.000",
        inTransit: "0.000",
        held: "0.000",
        knownValue: "60.0000",
        unknownCostQuantity: "0.000",
        expiredLots: "0",
        lowStock: "0",
        openTransfers: "0",
      });
    if (path === "inventory/stock")
      return reply({
        items: [
          {
            id: position,
            productId: product,
            binId: bin,
            lotId: lot,
            sku: "TEST-LOT",
            name: "Browser contract product",
            unit: "each",
            binCode: "SALES",
            kind: "sellable",
            lotCode: "LOT-VERIFIED",
            expiresOn: null,
            unitCost: "5.0000",
            quantity: "12.000",
            available: "12.000",
            value: "60.0000",
            revision: "1",
            provenance: "grn",
          },
        ],
        next: null,
      });
    if (path === "inventory/movements") {
      await historyReady;
      return reply({ items: [], next: null });
    }
    if (path === "inventory/reports") return reply([]);
    return route.fulfill({
      headers,
      status: 503,
      json: { code: "UNCONFIGURED_UI_FIXTURE" },
    });
  });
  await page.goto("http://127.0.0.1:5175");
  await expect(
    page.getByRole("heading", { name: "Inventory operations" }),
  ).toBeVisible();
  await expect(page.getByText("60.0000", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Stock", exact: true }).click();
  await expect(page.getByText("LOT-VERIFIED", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Product movement history" }),
  ).toBeVisible();
  const close = page.getByRole("button", { name: "Close inventory dialog" });
  await expect(close).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeVisible();
  releaseHistory();
  await expect(close).toBeEnabled();
  await close.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Reports", exact: true }).click();
  await expect(
    page.getByRole("combobox", { name: "Inventory report type" }),
  ).toBeVisible();
  await page.screenshot({
    path: "test-results/inventory-workbench.png",
    fullPage: true,
  });
  expect(errors).toEqual([]);
});
