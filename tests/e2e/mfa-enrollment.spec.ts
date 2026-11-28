import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";

// Browser-only fixtures: these test UI expiry, not authentication acceptance.
test("MFA enrollment clears its secret when the server deadline expires", async ({
  page,
}) => {
  const identity = {
    userId: randomUUID(),
    organizationId: randomUUID(),
    sessionId: randomUUID(),
    deviceId: randomUUID(),
    branchId: null,
    terminalId: null,
    permissions: [],
    globalPermissions: [],
    mfaVerified: false,
    mfaRequired: true,
    stepUpAt: null,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    displayName: "Enrollment UI fixture",
  };
  await page.route("**/api/v1/auth/**", async (route) => {
    const headers = {
      "access-control-allow-origin": "http://127.0.0.1:5174",
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "content-type,x-csrf-token",
      "access-control-allow-methods": "GET,POST,OPTIONS",
    };
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/auth/me"))
      return route.fulfill({ headers, json: identity });
    if (url.pathname.endsWith("/auth/csrf"))
      return route.fulfill({
        headers,
        json: { csrfToken: "browser-test-fixture" },
      });
    if (url.pathname.endsWith("/auth/mfa/enroll"))
      return route.fulfill({
        headers,
        json: {
          secret: "JBSWY3DPEHPK3PXP",
          uri: "otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP",
          expiresAt: new Date(Date.now() + 2000).toISOString(),
        },
      });
    return route.fulfill({
      headers,
      status: 404,
      json: { code: "UNEXPECTED_TEST_REQUEST" },
    });
  });
  await page.goto("http://127.0.0.1:5174/mfa-enrollment");
  await page.getByLabel("Current password").fill("browser fixture input");
  await page.getByRole("button", { name: "Set up authenticator", exact: true }).click();
  await expect(
    page.getByText("JBSWY3DPEHPK3PXP", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("status")).toContainText("Enrollment expired", {
    timeout: 10000,
  });
  await expect(page.getByText("JBSWY3DPEHPK3PXP", { exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByLabel("Current password")).toBeVisible();
});
