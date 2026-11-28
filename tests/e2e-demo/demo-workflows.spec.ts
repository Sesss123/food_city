import { expect, test, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

type Role = "admin" | "supervisor" | "cashier" | "warehouse";
type DemoState = { urls: Record<string, string>; credentialsPath: string };
const state = JSON.parse(readFileSync(process.env.RETAILNEX_DEMO_STATE_PATH!, "utf8")) as DemoState;
const identities = JSON.parse(readFileSync(state.credentialsPath, "utf8")) as { organization: string; users: Record<Role, { email: string; password: string }> };
const appUrl = (name: string) => state.urls[name]!;

async function login(page: Page, app: string, role: Role, branch?: string) {
  const base = appUrl(app);
  await page.goto(new URL("login", base.endsWith("/") ? base : `${base}/`).href);
  const identity = identities.users[role];
  await page.getByLabel("Organization code", { exact: true }).fill(identities.organization);
  await page.getByLabel("Email", { exact: true }).fill(identity.email);
  await page.getByLabel("Password", { exact: true }).fill(identity.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const branchSelector = page.locator("select");
  const mfa = page.getByLabel("Authenticator or recovery code", { exact: true });
  await expect.poll(async () => await branchSelector.count() > 0 || !page.url().endsWith("/login"), { timeout: 20_000 }).toBeTruthy();
  if (await branchSelector.count()) {
    if (!branch) throw new Error(`${role} requires an explicit branch selection`);
    await expect(branchSelector).toBeVisible();
    await branchSelector.selectOption({ label: branch });
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await expect(mfa).toHaveCount(0);
  await expect(page).not.toHaveURL(/\/login$/);
  const meResponse = await page.request.get(`${appUrl("API")}/api/v1/auth/me`);
  expect(meResponse.status()).toBe(200);
  if (process.env.RETAILNEX_REMOTE_TEST === "true") {
    const cookies = await page.context().cookies(base);
    expect(cookies.some((cookie) => cookie.name === "__Host-retail_session" && cookie.secure && cookie.httpOnly && cookie.sameSite === "Strict" && cookie.path === "/")).toBeTruthy();
  }
  const me = await meResponse.json() as { displayName: string; organizationId: string };
  expect(me.displayName).toBe(`Demo ${role[0]!.toUpperCase()}${role.slice(1)}`);
  expect(me.organizationId).toBeTruthy();
}

test("demo Admin authenticates, opens Catalog, and reads branch catalog from the API", async ({ page }, testInfo) => {
  await login(page, "admin-web", "admin");
  await expect(page.getByRole("button", { name: "Catalog & pricing" })).toBeVisible();
  if (process.env.RETAILNEX_REMOTE_TEST === "true") {
    const source = await page.locator("script[type='module']").first().getAttribute("src");
    expect(source).toMatch(/^\/admin\//);
    expect((await page.request.get(`${appUrl("API")}/api/docs`)).status()).toBe(404);
  }
  await page.getByRole("button", { name: "Use dark mode", exact: true }).click();
  await page.getByRole("button", { name: "Catalog & pricing" }).click();
  await expect(page.getByRole("heading", { name: "Product, category and pricing setup" })).toBeVisible();
  const surfaceFor = (heading: string) => page.locator(".dark-surface").filter({ has: page.getByRole("heading", { name: heading, exact: true }) }).first();
  const branchSurface = surfaceFor("Branch catalog activation");
  const globalSurface = surfaceFor("Global Product Master");
  const requestsSurface = surfaceFor("Product requests");
  const reviewSurface = surfaceFor("Platform product review");
  for (const surface of [branchSurface, globalSurface, requestsSurface, reviewSurface]) {
    await expect(surface).toBeVisible();
    expect(await surface.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe("rgb(255, 255, 255)");
  }
  const bounds = await Promise.all([branchSurface, globalSurface, requestsSurface, reviewSurface].map((surface) => surface.boundingBox()));
  for (let index = 1; index < bounds.length; index++) {
    expect(bounds[index]!.y).toBeGreaterThan(bounds[index - 1]!.y + bounds[index - 1]!.height + 12);
  }
  await page.screenshot({ path: testInfo.outputPath("catalog-dark-theme.png"), fullPage: true });
  await page.getByLabel("Catalog branch", { exact: true }).selectOption({ label: "DEMO01 · Demo Main Shop" });
  await page.getByRole("button", { name: "Load catalog", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: "DEMO-RICE-1K" })).toContainText("Demo Rice 1 kg");
  await expect(page.getByRole("row").filter({ hasText: "DEMO-RICE-1K" })).toContainText("Active");
});

test("demo Warehouse authenticates and reads seeded branch stock", async ({ page }) => {
  await login(page, "warehouse-web", "warehouse", "Demo Riverside Shop");
  await expect(page.getByRole("heading", { name: "Inventory operations" })).toBeVisible();
  await page.getByRole("button", { name: "Stock", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Availability & lot detail" })).toBeVisible();
  await expect(page.getByText("DEMO-RICE-1K", { exact: false }).first()).toBeVisible();
});

test("demo Cashier opens a shift, scans a barcode, takes cash, and reconciles PostgreSQL", async ({ page }) => {
  test.setTimeout(120_000);
  await login(page, "pos-web", "cashier", "Demo Main Shop");
  const require = createRequire(new URL("../../apps/api/package.json", import.meta.url));
  const { Client } = require("pg") as { Client: new (options: { connectionString: string }) => { connect(): Promise<void>; query<T = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>; end(): Promise<void> } };
  const runtime = Object.fromEntries(readFileSync(process.env.RETAILNEX_DEMO_RUNTIME_ENV!, "utf8").split(/\r?\n/).filter(Boolean).map(line => { const i = line.indexOf("="); return [line.slice(0, i), line.slice(i + 1)]; }));
  const db = new Client({ connectionString: runtime.DATABASE_URL! });
  await db.connect();
  let before: { sales: number; stock: string; sale_moves: number };
  try {
    before = (await db.query<{ sales: number; stock: string; sale_moves: number }>(`SELECT
      (SELECT count(*)::int FROM retail.sales WHERE branch_id=$1) AS sales,
      (SELECT quantity::text FROM retail.stock WHERE branch_id=$1 AND product_id=$2) AS stock,
      (SELECT count(*)::int FROM retail.stock_movements WHERE branch_id=$1 AND product_id=$2 AND kind='sale') AS sale_moves`, ["de000000-0000-4000-8000-000000000011", "de000000-0000-4000-8000-000000000101"])).rows[0]!;
  } finally { await db.end(); }

  await page.getByLabel("TERMINAL", { exact: true }).selectOption({ label: "Demo Main Shop / DEMO-POS-01" });
  const openingFloat = page.getByLabel("Opening float · LKR", { exact: true });
  const shiftOpen = page.getByText("Shift open", { exact: true });
  // The current-shift request resolves asynchronously. Wait for the real state
  // before deciding to open, so a persisted demo shift is reused idempotently.
  await expect.poll(async () => await shiftOpen.isVisible() || await openingFloat.isVisible(), { timeout: 20_000 }).toBeTruthy();
  if (!(await shiftOpen.isVisible())) {
    await expect(openingFloat).toBeVisible();
    await openingFloat.fill("5000");
    const opened = page.waitForResponse(response => response.url().includes("/pos/shifts") && response.request().method() === "POST");
    await page.getByRole("button", { name: /Open shift/ }).click();
    expect((await opened).ok()).toBeTruthy();
  }
  await expect(shiftOpen).toBeVisible();

  await page.getByLabel("Barcode or PLU", { exact: true }).fill("9550000001001");
  const lookup = page.waitForResponse(response => response.url().includes("/pos/lookup") || response.url().includes("/pos/search"));
  await page.getByRole("button", { name: "Add", exact: true }).click();
  expect((await lookup).ok()).toBeTruthy();
  await expect(page.getByRole("heading", { name: "Shopping basket" })).toContainText("1");
  await expect(page.getByText("Demo Rice 1 kg", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("23.70", { exact: false }).first()).toBeVisible();
  await page.getByRole("button", { name: /Take payment/ }).click();
  await page.getByLabel("Cash received · LKR", { exact: true }).fill("500");
  const checkout = page.waitForResponse(response => response.url().includes("/pos/checkout") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Complete sale", exact: true }).click();
  const checkoutResponse = await checkout;
  expect(checkoutResponse.status()).toBe(201);
  const receipt = await checkoutResponse.json() as { receiptNumber: string; total: string; change: string };
  expect(receipt.receiptNumber).toBeTruthy();
  expect(Number(receipt.total)).toBe(320);
  expect(Number(receipt.change)).toBe(180);
  await expect(page.getByText(receipt.receiptNumber, { exact: true }).last()).toBeVisible();

  const verify = new Client({ connectionString: runtime.DATABASE_URL! });
  await verify.connect();
  try {
    const after = (await verify.query<{ sales: number; stock: string; sale_moves: number; payments: number; sale_total: string; tax: string; change: string }>(`SELECT
      (SELECT count(*)::int FROM retail.sales WHERE branch_id=$1) AS sales,
      (SELECT quantity::text FROM retail.stock WHERE branch_id=$1 AND product_id=$2) AS stock,
      (SELECT count(*)::int FROM retail.stock_movements WHERE branch_id=$1 AND product_id=$2 AND kind='sale') AS sale_moves,
      (SELECT count(*)::int FROM retail.tenders t JOIN retail.sales s ON s.id=t.sale_id WHERE s.branch_id=$1 AND s.receipt_number=$3) AS payments,
      (SELECT total::text FROM retail.sales WHERE receipt_number=$3) AS sale_total,
      (SELECT tax::text FROM retail.sales WHERE receipt_number=$3) AS tax,
      (SELECT change::text FROM retail.sales WHERE receipt_number=$3) AS change`, ["de000000-0000-4000-8000-000000000011", "de000000-0000-4000-8000-000000000101", receipt.receiptNumber])).rows[0]!;
    expect(after.sales).toBe(before.sales + 1);
    expect(after.stock).toBe((Number(before.stock) - 1).toFixed(3));
    expect(after.sale_moves).toBe(before.sale_moves + 1);
    expect(after.payments).toBe(1);
    expect(Number(after.sale_total)).toBe(320);
    expect(Number(after.tax)).toBe(23.7);
    expect(Number(after.change)).toBe(180);
  } finally { await verify.end(); }
});
