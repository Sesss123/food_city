import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
const ids = {
  user: randomUUID(),
  org: randomUUID(),
  device: randomUUID(),
  session: randomUUID(),
  branch: randomUUID(),
  terminal: randomUUID(),
  shift: randomUUID(),
  product: randomUUID(),
  sale: randomUUID(),
  quote: randomUUID(),
  line: randomUUID(),
};
// Browser fixtures exercise UI contracts only. Domain SQL tests exercise the real checkout services.
async function fixtures(page: Page, failFirst = false) {
  let submissions = 0;
  const product = {
    id: ids.product,
    sku: "TEST-MILK",
    name: "Milk · browser test fixture",
    unit: "each",
    plu: "1001",
    price: "100.0000",
    taxBps: 0,
    taxInclusive: true,
    stock: "20.000",
  };
  const shift = {
    id: ids.shift,
    terminalId: ids.terminal,
    openingFloat: "1000.0000",
    openedAt: new Date().toISOString(),
    closedAt: null,
    expectedCash: null,
    countedCash: null,
    variance: null,
  };
  const receipt = {
    id: ids.sale,
    organizationName: "Browser fixture retailer",
    branchName: "Browser fixture branch",
    terminalCode: "TEST-01",
    receiptNumber: "TEST-RECEIPT-0001",
    createdAt: new Date().toISOString(),
    currency: "LKR",
    total: "123.4500",
    tax: "0.0000",
    discount: "0.0000",
    change: "76.5500",
    branchId: ids.branch,
    terminalId: ids.terminal,
    lines: [
      {
        id: ids.line,
        productId: ids.product,
        name: product.name,
        sku: product.sku,
        unit: "each",
        quantity: "1.000",
        returnedQuantity: "0.000",
        total: "123.4500",
        tax: "0.0000",
      },
    ],
    tenders: [{ method: "cash", amount: "200.0000", applied: "123.4500" }],
  };
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url()),
      method = route.request().method();
    const headers = {
      "access-control-allow-origin": "http://127.0.0.1:5173",
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "content-type,x-csrf-token",
      "access-control-allow-methods": "GET,POST,OPTIONS",
    };
    const reply = (json: unknown, status = 200) =>
      route.fulfill({ headers, json, status });
    if (method === "OPTIONS") return route.fulfill({ headers, status: 204 });
    const path = url.pathname.replace("/api/v1/", "");
    if (path === "health/ready")
      return reply({
        status: "ok",
        dependencies: { postgres: true, redis: true },
      });
    if (path === "auth/csrf")
      return reply({ csrfToken: "isolated-ui-fixture" });
    if (path === "auth/me")
      return reply({
        userId: ids.user,
        organizationId: ids.org,
        deviceId: ids.device,
        sessionId: ids.session,
        branchId: ids.branch,
        terminalId: null,
        permissions: [
          "pos.sales.create",
          "pos.sales.read",
          "catalog.read",
          "pricing.read",
          "security.approvals.request",
        ],
        globalPermissions: [],
        mfaVerified: false,
        mfaRequired: false,
        stepUpAt: null,
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        displayName: "Browser test cashier",
      });
    if (path === "pos/terminals")
      return reply([
        {
          id: ids.terminal,
          branchId: ids.branch,
          code: "TEST-01",
          branch: "Browser fixture branch",
        },
      ]);
    if (path === "pos/shifts/current") return reply(null);
    if (path === "pos/shifts") return reply(shift, 201);
    if (path === "pos/products" || path === "pos/lookup")
      return reply({ items: [product], next: null });
    if (path === "pos/quotes") {
      const body = route.request().postDataJSON();
      return reply(
        {
          id: ids.quote,
          expiresAt: new Date(Date.now() + 120000).toISOString(),
          approvalRequired: false,
          lines: body.lines.map((l: { quantity: string }) => ({
            productId: ids.product,
            sku: product.sku,
            name: product.name,
            unit: "each",
            quantity: l.quantity,
            price: '123.4500',
            taxBps: 0,
            taxInclusive: true,
            discountBps: 0,
            promotionBps: 0,
            base: "123.4500",
            discount: "0.0000",
            couponDiscount: "0.0000",
            tax: "0.0000",
            total: "123.4500",
          })),
          subtotal: "123.4500",
          discount: "0.0000",
          tax: "0.0000",
          total: "123.4500",
          manualDiscount: "0.0000",
        },
        201,
      );
    }
    if (path === "pos/checkout") {
      const body = route.request().postDataJSON();
      expect(
        body.tenders.every((t: { amount: string }) =>
          /^(0|[1-9]\d*)(\.\d{1,2})?$/.test(t.amount),
        ),
      ).toBe(true);
      submissions++;
      if (failFirst && submissions === 1) return route.abort("connectionreset");
      await new Promise((resolve) => setTimeout(resolve, 500));
      return reply(
        {
          ...receipt,
          change:
            body.tenders[0].amount === "123.45" ? "0.0000" : receipt.change,
        },
        201,
      );
    }
    if (path === "pos/checkout/recover")
      return reply({ status: "committed", receipt }, 201);
    if (path === "pos/payments")
      return reply(
        {
          id: randomUUID(),
          status: "unavailable",
          method: "card",
          amount: "123.45",
          message: "No acquiring adapter is configured",
        },
        201,
      );
    if (path === "pos/held") return reply([]);
    if (path === "pos/customers") return reply([]);
    return reply({ code: "TEST_ROUTE_NOT_CONFIGURED" }, 503);
  });
  return { submissions: () => submissions };
}
async function basket(page: Page) {
  await page.goto("http://127.0.0.1:5173");
  await page.getByLabel("TERMINAL", { exact: true }).selectOption(ids.terminal);
  await page.getByLabel("Opening float · LKR").fill("1000");
  await page.getByRole("button", { name: "Open shift →" }).click();
  const scanner = page.getByLabel("Barcode or PLU");
  await scanner.fill("1001");
  await scanner.press("Enter");
  await expect(page.locator(".grand-total")).toContainText("123.45");
  await expect(page.locator('.basket-line .line-price')).toContainText('123.45');
}
test("checkout uses the server total and prevents double submission", async ({
  page,
}) => {
  const server = await fixtures(page);
  await basket(page);
  await page.screenshot({
    path: "docs/screenshots/pos-checkout-fixture.png",
    fullPage: true,
  });
  await page.getByRole("button", { name: /Take payment/ }).click();
  const dialog = page.getByRole("dialog", {
    name: "Take payment",
    exact: true,
  });
  await dialog.getByLabel("Cash received · LKR").fill("200");
  await dialog.getByRole("button", { name: "Complete sale" }).dblclick();
  await expect(
    page.getByRole("dialog", { name: "Receipt", exact: true }),
  ).toContainText("TEST-RECEIPT-0001");
  expect(server.submissions()).toBe(1);
});
test("exact cash defaults to valid currency minor units", async ({ page }) => {
  const server = await fixtures(page);
  await basket(page);
  await page.getByRole("button", { name: /Take payment/ }).click();
  const dialog = page.getByRole("dialog", {
    name: "Take payment",
    exact: true,
  });
  await expect(dialog.getByLabel("Cash received · LKR")).toHaveValue("123.45");
  await dialog.getByRole("button", { name: "Complete sale" }).click();
  await expect(
    page.getByRole("dialog", { name: "Receipt", exact: true }),
  ).toContainText("TEST-RECEIPT-0001");
  expect(server.submissions()).toBe(1);
});
test("unconfigured card payment cannot submit a sale", async ({ page }) => {
  const server = await fixtures(page);
  await basket(page);
  await page.getByRole("button", { name: /Take payment/ }).click();
  const dialog = page.getByRole("dialog", {
    name: "Take payment",
    exact: true,
  });
  await dialog.getByRole("button", { name: /^Card/ }).click();
  await dialog.getByRole("button", { name: "Complete sale" }).click();
  await expect(dialog.getByRole("alert")).toContainText("No acquiring adapter");
  expect(server.submissions()).toBe(0);
});
test("a lost payment response preserves the basket and recovers the committed receipt", async ({
  page,
}) => {
  const server = await fixtures(page, true);
  await basket(page);
  await page.getByRole("button", { name: /Take payment/ }).click();
  const dialog = page.getByRole("dialog", {
    name: "Take payment",
    exact: true,
  });
  await dialog.getByLabel("Cash received · LKR").fill("200");
  await dialog.getByRole("button", { name: "Complete sale" }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await page.reload();
  await expect(
    page.getByText("Payment outcome requires confirmation", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Check outcome / safely cancel", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Receipt", exact: true }),
  ).toContainText("TEST-RECEIPT-0001");
  expect(server.submissions()).toBe(1);
});
