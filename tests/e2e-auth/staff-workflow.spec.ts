import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { refreshBrowserStepUp } from "../../scripts/lib/playwright-auth-bridge.mjs";
import { totp } from "../../scripts/lib/e2e-totp.mjs";
import { test, expect } from "@playwright/test";

test("staff create, edit, independently approved branch role and disable", async ({ page, browser }) => {
  test.skip(process.env.UI_AUDIT !== "1");
  test.setTimeout(600000);
  const admin = new URL(process.env.AUTH_POS_URL!); admin.port = String(Number(admin.port) + 1);
  const supervisor = await browser.newContext({ storageState: process.env.AUTH_POS_SUPERVISOR_STATE });
  try {
    const reviewer = await supervisor.newPage();
    const fixture=JSON.parse(readFileSync(process.env.AUTH_POS_FIXTURE_FILE!,"utf8"));
    const fresh=async(target:typeof page,identity=fixture.requester)=>{
      const me=await(await target.request.get(`${process.env.AUTH_POS_API}/api/v1/auth/me`)).json();
      if(!me.stepUpAt||Date.now()-Date.parse(me.stepUpAt)>180000) await refreshBrowserStepUp(target.context(),process.env.AUTH_POS_API!,admin.origin,identity,totp(identity.secret));
    };
    await fresh(page);
    const approve = async (id: string) => {
      await fresh(reviewer,fixture.approver);
      await reviewer.goto(new URL("/approvals", admin).href);
      const result = reviewer.waitForResponse(r => r.url().includes(`/${id}/decision`) && r.request().method() === "POST");
      await reviewer.getByRole("listitem").filter({ hasText: id }).getByRole("button", { name: "Approve", exact: true }).click();
      expect((await result).ok()).toBeTruthy();
    };
    await page.goto(new URL("/users", admin).href);
    const email = `browser-${randomUUID()}@acceptance.test`;
    await page.getByLabel("Display name", { exact: true }).fill("Browser Staff");
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel(/Initial password/).fill(`Staff_${randomUUID()}`);
    const created = page.waitForResponse(r => r.url().endsWith("/security/users") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Create user", exact: true }).click();
    const createdResponse=await created; expect(createdResponse.status()).toBe(201);
    const staff=await createdResponse.json();
    const restricted = await browser.newContext({storageState:process.env.AUTH_POS_STAFF_RESTRICTED_STATE});
    try {
      const deniedPage = await restricted.newPage();
      await deniedPage.goto(new URL("/users", admin).href);
      await expect(deniedPage.getByRole("button", { name: "Create user", exact: true })).toHaveCount(0);
      const deniedCsrf = await deniedPage.request.get(`${process.env.AUTH_POS_API}/api/v1/auth/csrf`);
      const deniedToken = (await deniedCsrf.json()).csrfToken;
      const unauthorized = await deniedPage.request.patch(`${process.env.AUTH_POS_API}/api/v1/security/users/${staff.id}`, { headers: { origin: admin.origin, "x-csrf-token": deniedToken }, data: { displayName: "Unauthorized change", email } });
      expect(unauthorized.status()).toBe(403);
      console.log("STAFF_UNAUTHORIZED_BROWSER_ACTIONS_PASS controls=hidden api=403");
    } finally { await restricted.close(); }
    let row = page.getByRole("row").filter({ hasText: email });
    await row.getByRole("button", { name: "Edit", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit staff profile" });
    await dialog.getByLabel("Display name").fill("Browser Staff Edited");
    await dialog.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(dialog).toBeHidden();
    await page.reload();
    await expect(page.getByRole("row").filter({ hasText: email })).toContainText("Browser Staff Edited");
    await page.getByRole("combobox", { name: "User", exact: true }).selectOption({ label: "Browser Staff Edited" });
    const role = page.getByRole("combobox", { name: "Role", exact: true });
    const cashier = await role.locator("option").filter({ hasText: /^cashier$/i }).getAttribute("value");
    expect(cashier).toBeTruthy();
    await role.selectOption(cashier!);
    await page.getByRole("combobox", { name: "Branch assignment", exact: true }).selectOption({ label: "NATIVE01 · Native Acceptance Branch" });
    const requested = page.waitForResponse(r => r.url().endsWith("/security/approvals") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Request role assignment", exact: true }).click();
    const assignmentResponse = await requested;
    expect(assignmentResponse.status()).toBe(201);
    const assignmentApproval = await assignmentResponse.json();
    await approve(assignmentApproval.id);
    const assigned=page.waitForResponse(r=>r.url().endsWith(`/security/users/${staff.id}/roles`) && r.request().method()==="POST");
    await page.getByRole("button", { name: "Assign approved role", exact: true }).click();
    expect((await assigned).ok()).toBeTruthy();
    row = page.getByRole("row").filter({ hasText: email });
    await expect(row).toContainText(/cashier/i);
    const revocation=page.waitForResponse(r=>r.url().endsWith("/security/approvals") && r.request().method()==="POST");
    await row.getByRole("button",{name:"Request approval: Revoke assignment",exact:true}).click();
    const revokeApproval=await (await revocation).json(); await approve(revokeApproval.id);
    const revoked=page.waitForResponse(r=>r.url().endsWith("/revoke") && r.request().method()==="POST");
    await row.getByRole("button",{name:"Revoke assignment",exact:true}).click(); expect((await revoked).ok()).toBeTruthy();
    await page.reload(); row=page.getByRole("row").filter({hasText:email});
    await expect(row.getByRole("button",{name:"Revoke assignment",exact:true})).toHaveCount(0);
    const disableRequested = page.waitForResponse(r => r.url().endsWith("/security/approvals") && r.request().method() === "POST");
    await fresh(page);
    await row.getByRole("button", { name: "Request approval: Disable user", exact: true }).click();
    const disableResponse = await disableRequested;
    expect(disableResponse.status()).toBe(201);
    const disableApproval = await disableResponse.json();
    await approve(disableApproval.id);
    const disabled = page.waitForResponse(r => r.url().endsWith("/disable") && r.request().method() === "POST");
    await row.getByRole("button", { name: "Disable user", exact: true }).click();
    expect((await disabled).ok()).toBeTruthy();
    // Existing-session invalidation for an authenticated disabled cashier is
    // exercised by security-lifecycle.spec.ts; this page is the active admin.
    await page.reload();
    await expect(page.getByRole("row").filter({ hasText: email })).toContainText("Disabled");
    const {Client}=createRequire(new URL("../../apps/api/package.json",import.meta.url))("pg"); const db=new Client({connectionString:process.env.AUTH_POS_DATABASE_URL});await db.connect();
    try {
      expect((await db.query('SELECT active,"displayName" FROM public."User" WHERE id=$1',[staff.id])).rows).toEqual([{active:false,displayName:"Browser Staff Edited"}]);
      expect((await db.query("SELECT count(*)::int AS total FROM identity.user_role_assignments WHERE user_id=$1 AND revoked_at IS NOT NULL",[staff.id])).rows[0].total).toBe(1);
      const events=(await db.query("SELECT action FROM identity.audit_records WHERE target_id=$1 ORDER BY sequence",[staff.id])).rows.map((r:{action:string})=>r.action);
      expect(events).toContain("security.user.profile.updated"); expect(events).toContain("security.user.disabled");
      console.log("STAFF_POSTGRES_LIFECYCLE_PASS");
    } finally {await db.end();}
  } finally {
    // Playwright force-closes pages/contexts after a test timeout. Preserve the
    // original test failure instead of masking it with storageState() on a
    // browser context that no longer exists.
    if (browser.isConnected() && !page.isClosed()) {
      await page.context().storageState({path:process.env.AUTH_POS_STATE!});
    }
    if (browser.isConnected() && supervisor.pages().length > 0) {
      await supervisor.storageState({path:process.env.AUTH_POS_SUPERVISOR_STATE!});
    }
    if (browser.isConnected()) await supervisor.close().catch(() => undefined);
  }
});
