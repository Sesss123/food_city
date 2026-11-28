import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { createBrowserAuthBridge, refreshBrowserStepUp } from "../../scripts/lib/playwright-auth-bridge.mjs";
import { totp } from "../../scripts/lib/e2e-totp.mjs";

test("real terminal edit, pairing, inactive/revoked rejection and disabled cashier session", async ({page,browser},info)=>{
  test.skip(process.env.SECURITY_ONLY!=="1"); test.setTimeout(600000); page.setDefaultTimeout(15000);
  const api=process.env.AUTH_POS_API!, admin=new URL(process.env.AUTH_POS_URL!);admin.port=String(Number(admin.port)+1);
  const fixture=JSON.parse(readFileSync(process.env.AUTH_POS_FIXTURE_FILE!,"utf8"));
  const supervisor=await browser.newContext({storageState:process.env.AUTH_POS_SUPERVISOR_STATE});
  const restricted=await browser.newContext({storageState:process.env.AUTH_POS_RESTRICTED_STATE});
  const paired=await browser.newContext({storageState:{cookies:[],origins:[]}});
  const fresh=async(target:Page,identity=fixture.requester)=>{
    const response=await target.request.get(`${api}/api/v1/auth/me`);expect(response.status(),"Existing actor session must remain valid").toBe(200);const me=await response.json();
    if(!me.stepUpAt||Date.now()-Date.parse(me.stepUpAt)>180000) await refreshBrowserStepUp(target.context(),api,admin.origin,identity,totp(identity.secret));
  };
  const mutate=async(target:Page,path:string,data:unknown,method="POST")=>{
    const {csrfToken}=await(await target.request.get(`${api}/api/v1/auth/csrf`)).json();
    return target.request.fetch(`${api}/api/v1/${path}`,{method,headers:{origin:admin.origin,"x-csrf-token":csrfToken},data});
  };
  try {
    const reviewer=await supervisor.newPage(),cashier=await restricted.newPage(),device=await paired.newPage();
    const cashierMe=await(await cashier.request.get(`${api}/api/v1/auth/me`)).json();
    const branches=await(await page.request.get(`${api}/api/v1/security/branches`)).json();
    const branch=branches.find((b:{code:string})=>b.code==="NATIVE01"); expect(branch).toBeTruthy();
    await fresh(page);await fresh(reviewer,fixture.approver);
    const approve=async(id:string)=>{
      await fresh(reviewer,fixture.approver);await reviewer.goto(new URL("/approvals",admin).href);
      const response=reviewer.waitForResponse(r=>r.url().endsWith(`/${id}/decision`)&&r.request().method()==="POST");
      await reviewer.getByRole("listitem").filter({hasText:id}).getByRole("button",{name:"Approve",exact:true}).click();expect((await response).status()).toBe(201);
    };
    const setup=async()=>{await fresh(page);await page.goto(new URL("/setup",admin).href);await page.getByRole("button",{name:"Terminal",exact:true}).click();};
    await setup();await page.getByRole("combobox",{name:"Branch",exact:true}).selectOption(branch.id);
    await page.getByLabel("Terminal code",{exact:true}).fill("SECURITY01");
    const registered=page.waitForResponse(r=>r.url().endsWith("/security/terminals")&&r.request().method()==="POST");
    await page.getByRole("button",{name:"Save and continue",exact:true}).click();
    const registeredResponse=await registered;expect(registeredResponse.status()).toBe(201);const terminal=await registeredResponse.json();
    const terminalRow=()=>page.locator("div.border-b").filter({has:page.locator("b").filter({hasText:/^SECURITY0[12]$/})});
    await terminalRow().getByRole("button",{name:"Details / Edit",exact:true}).click();
    const details=page.getByRole("dialog",{name:"Terminal details",exact:true});await expect(details).toContainText("Never connected");
    await details.getByLabel("Terminal code",{exact:true}).fill("invalid code");
    expect(await details.getByLabel("Terminal code",{exact:true}).evaluate(node=>(node as HTMLInputElement).checkValidity())).toBe(false);
    await details.getByLabel("Terminal code",{exact:true}).fill("POS01");
    const conflict=page.waitForResponse(r=>r.url().endsWith(`/security/terminals/${terminal.id}`)&&r.request().method()==="PATCH");
    await details.getByRole("button",{name:"Save terminal changes",exact:true}).click();expect((await conflict).status()).toBe(409);
    await expect(details.getByRole("alert")).toContainText("Terminal code already exists");
    await expect(details.getByLabel("Terminal code",{exact:true})).toHaveValue("POS01");
    await details.getByLabel("Terminal code",{exact:true}).fill("SECURITY02");
    const edited=page.waitForResponse(r=>r.url().endsWith(`/security/terminals/${terminal.id}`)&&r.request().method()==="PATCH");
    await details.getByRole("button",{name:"Save terminal changes",exact:true}).click();expect((await edited).status()).toBe(200);
    await details.getByRole("button",{name:"Close inventory dialog"}).click();await page.reload();await page.getByRole("button",{name:"Terminal",exact:true}).click();await expect(terminalRow()).toContainText("SECURITY02");
    expect((await mutate(page,`security/terminals/${terminal.id}`,{code:"POS01"},"PATCH")).status()).toBe(409);
    expect((await mutate(page,`security/terminals/${terminal.id}`,{code:"SECURITY02"},"PATCH")).status()).toBe(200);
    expect((await mutate(page,`security/terminals/${terminal.id}/status`,{active:true})).status()).toBe(201);
    expect((await mutate(page,`security/terminals/${randomUUID()}`,{code:"MISSING"},"PATCH")).status()).toBe(404);
    expect((await mutate(page,`security/terminals/${terminal.id}`,{code:"MOVE",branchId:randomUUID()},"PATCH")).status()).toBe(400);
    expect((await mutate(cashier,`security/terminals/${terminal.id}`,{code:"DENIED"},"PATCH")).status()).toBe(403);
    expect((await mutate(cashier,`security/terminals/${terminal.id}/status`,{active:false})).status()).toBe(403);
    expect((await page.request.patch(`${api}/api/v1/security/terminals/${terminal.id}`,{headers:{origin:admin.origin,"x-csrf-token":"invalid"},data:{code:"DENIED"}})).status()).toBe(403);
    expect((await mutate(cashier,`security/users/${fixture.requester.userId}`,{displayName:"Denied",email:fixture.requester.email},"PATCH")).status()).toBe(403);
    const mainTerminal=(await(await page.request.get(`${api}/api/v1/security/terminals`)).json()).find((t:{code:string})=>t.code==="POS01");
    expect((await mutate(page,`security/terminals/${mainTerminal.id}/status`,{active:false})).status()).toBe(409);
    // A separate tenant exercises MFA without step-up, then ownership after step-up.
    const foreign=createBrowserAuthBridge(api,admin.origin);
    const foreignAuth=await foreign.client.authenticate({organization:fixture.companyB.organizationCode,...fixture.companyB,secret:totp(fixture.companyB.secret),deviceName:"foreign-terminal-audit"});
    expect(foreignAuth.me.mfaVerified).toBe(true);
    // MFA challenge itself establishes recent step-up. Simulate elapsed time only
    // on this disposable session; the actual guard must then deny the mutation.
    const {Client:ExpiryClient}=createRequire(new URL("../../apps/api/package.json",import.meta.url))("pg");const expiryDb=new ExpiryClient({connectionString:process.env.AUTH_POS_DATABASE_URL});await expiryDb.connect();
    try { expect((await expiryDb.query("UPDATE identity.user_sessions SET step_up_at=now()-interval '10 minutes' WHERE id=$1 AND user_id=$2 RETURNING id",[foreignAuth.me.sessionId,fixture.companyB.userId])).rows).toHaveLength(1); } finally {await expiryDb.end();}
    await expect(foreign.client.request(`security/terminals/${terminal.id}`,{method:"PATCH",body:JSON.stringify({code:"FOREIGN"})})).rejects.toThrow("403");
    await foreign.client.stepUp({password:fixture.companyB.password,code:totp(fixture.companyB.secret,Math.floor(Date.now()/30000)+1)});
    await expect(foreign.client.request(`security/terminals/${terminal.id}`,{method:"PATCH",body:JSON.stringify({code:"FOREIGN"})})).rejects.toThrow("404");
    await expect(foreign.client.request(`security/users/${fixture.cashier.userId}`,{method:"PATCH",body:JSON.stringify({displayName:"Foreign",email:fixture.cashier.email})})).rejects.toThrow("404");
    await page.goto(new URL("/devices",admin).href);
    await page.getByLabel("Device name",{exact:true}).fill("Security terminal device");await page.getByLabel("Branch UUID",{exact:true}).fill(branch.id);await page.getByLabel("Terminal UUID",{exact:true}).fill(terminal.id);
    const enrolled=page.waitForResponse(r=>r.url().endsWith("/security/devices")&&r.request().method()==="POST");
    await page.getByRole("button",{name:"Register terminal device",exact:true}).click();const enrollment=await enrolled;expect(enrollment.status()).toBe(201);const trusted=await enrollment.json();
    await page.getByRole("button",{name:"Dismiss",exact:true}).click();
    await device.goto(new URL("/pair-device",admin).href);await device.getByLabel("One-time enrollment transfer credential").fill(trusted.credential);
    const pairing=device.waitForResponse(r=>r.url().endsWith("/auth/pair-device")&&r.request().method()==="POST");await device.getByRole("button",{name:"Pair terminal",exact:true}).click();expect((await pairing).status()).toBe(200);
    await expect(device.getByText("Terminal paired in an HttpOnly cookie.",{exact:false})).toBeVisible();
    const pairedCredential=(await paired.cookies(api)).find(cookie=>cookie.name==="retail_device")?.value;expect(pairedCredential).toBeTruthy();
    const mainOrganization=(await page.request.get(`${api}/api/v1/auth/me`).then(r=>r.json())).organizationId;
    const {Client:ScopeClient}=createRequire(new URL("../../apps/api/package.json",import.meta.url))("pg");const scopeDb=new ScopeClient({connectionString:process.env.AUTH_POS_DATABASE_URL});await scopeDb.connect();
    let organizationCodeForScope:string;
    try { organizationCodeForScope=(await scopeDb.query('SELECT code FROM public."Organization" WHERE id=$1',[mainOrganization])).rows[0].code; } finally {await scopeDb.end();}
    const beforeRemoval=createBrowserAuthBridge(api,admin.origin), managerCounter=Math.floor(Date.now()/30000);
    const originalManager=await beforeRemoval.client.authenticate({organization:organizationCodeForScope,...fixture.reviewer2,secret:totp(fixture.reviewer2.secret,managerCounter),deviceName:"manager-before-role-revocation"});
    expect(originalManager.me.globalPermissions).toContain("security.devices.manage");
    // Exercise a real branch-scoped manager: remove its disposable global role,
    // then grant the smaller branch role through independent approval.
    await fresh(page);
    const users=await(await page.request.get(`${api}/api/v1/security/users`)).json();
    expect(Array.isArray(users)).toBe(true);
    const manager=users.find((u:{id:string})=>u.id===fixture.reviewer2.userId);expect(manager).toBeTruthy();
    const removal=await mutate(page,"security/approvals",{action:"security.role.revoke",targetId:manager.assignments[0].id,branchId:null});expect(removal.status()).toBe(201);const removeApproval=await removal.json();await approve(removeApproval.id);
    expect((await mutate(page,`security/assignments/${manager.assignments[0].id}/revoke`,{approvalId:removeApproval.id})).status()).toBe(201);
    await expect(beforeRemoval.client.request("auth/me")).rejects.toThrow("401");
    const roleResponse=await mutate(page,"security/roles",{code:"terminal-scope-auditor",name:"Terminal scope auditor",permissions:["security.devices.read","security.devices.manage"]});expect(roleResponse.status()).toBe(201);const role=await roleResponse.json();
    const grant=await mutate(page,"security/approvals",{action:"security.role.assign",targetId:fixture.reviewer2.userId,branchId:branch.id,roleId:role.id,expiresAt:null});expect(grant.status()).toBe(201);const grantApproval=await grant.json();await approve(grantApproval.id);
    expect((await mutate(page,`security/users/${fixture.reviewer2.userId}/roles`,{roleId:role.id,branchId:branch.id,expiresAt:null,approvalId:grantApproval.id})).status()).toBe(201);
    const otherBranchResponse=await mutate(page,"security/branches",{code:"TERMINALOTHER",name:"Other terminal branch",timezone:"Asia/Colombo",active:true});expect(otherBranchResponse.status()).toBe(201);const otherBranch=await otherBranchResponse.json();
    const otherTerminalResponse=await mutate(page,"security/terminals",{branchId:otherBranch.id,code:"OTHER01"});expect(otherTerminalResponse.status()).toBe(201);const otherTerminal=await otherTerminalResponse.json();
    const scoped=createBrowserAuthBridge(api,admin.origin);for(const cookie of await paired.cookies(api))scoped.client.cookies.set(cookie.name,cookie.value);
    await expect.poll(()=>Math.floor(Date.now()/30000),{timeout:35000,intervals:[1000]}).toBeGreaterThan(managerCounter);
    const scopedAuth=await scoped.client.authenticate({organization:organizationCodeForScope,...fixture.reviewer2,secret:totp(fixture.reviewer2.secret),deviceName:"branch-scoped-manager"});expect(scopedAuth.me.branchId).toBe(branch.id);expect(scopedAuth.me.permissions).toContain("security.devices.manage");
    await scoped.client.stepUp({password:fixture.reviewer2.password,code:totp(fixture.reviewer2.secret,Math.floor(Date.now()/30000)+1)});
    const visibleTerminals=await scoped.client.request("security/terminals");
    expect(visibleTerminals.some((t:{id:string})=>t.id===terminal.id)).toBe(true);
    expect(visibleTerminals.every((t:{branchId:string})=>t.branchId===branch.id)).toBe(true);
    await scoped.client.request(`security/terminals/${terminal.id}`,{method:"PATCH",body:JSON.stringify({code:"SECURITY02"})});
    await expect(scoped.client.request(`security/terminals/${otherTerminal.id}`,{method:"PATCH",body:JSON.stringify({code:"DENIED"})})).rejects.toThrow("403");
    await expect(scoped.client.request("security/devices",{method:"POST",body:JSON.stringify({name:"Denied other branch",branchId:otherBranch.id,terminalId:otherTerminal.id})})).rejects.toThrow("403");
    console.log("TERMINAL_BRANCH_SCOPE_PASS own=200 other-edit=403 other-enroll=403");
    // Wait for a current unused counter, rather than replay the fixture login code.
    const consumed=Math.floor(Date.parse(cashierMe.stepUpAt)/30000)+1;
    await expect.poll(()=>Math.floor(Date.now()/30000),{timeout:65000,intervals:[1000]}).toBeGreaterThan(consumed);
    const login=createBrowserAuthBridge(api,admin.origin);for(const cookie of await paired.cookies(api))login.client.cookies.set(cookie.name,cookie.value);
    const organization=(await page.request.get(`${api}/api/v1/auth/me`).then(r=>r.json())).organizationId;
    const {Client}=createRequire(new URL("../../apps/api/package.json",import.meta.url))("pg");const db=new Client({connectionString:process.env.AUTH_POS_DATABASE_URL});await db.connect();
    try {
      const organizationCode=(await db.query('SELECT code FROM public."Organization" WHERE id=$1',[organization])).rows[0].code;
      const authenticated=await login.client.authenticate({organization:organizationCode,...fixture.cashier,secret:totp(fixture.cashier.secret),deviceName:"paired-security-browser"});expect(authenticated.me.terminalId).toBe(terminal.id);
      await paired.addCookies(login.storageState().cookies);expect((await device.request.get(`${api}/api/v1/auth/me`)).status()).toBe(200);
      await setup();page.once("dialog",d=>d.accept());const inactive=page.waitForResponse(r=>r.url().endsWith(`/${terminal.id}/status`)&&r.request().method()==="POST");await terminalRow().getByRole("button",{name:"Deactivate",exact:true}).click();expect((await inactive).status()).toBe(201);
      expect((await device.request.get(`${api}/api/v1/auth/me`)).status()).toBe(401);
      page.once("dialog",d=>d.accept());const active=page.waitForResponse(r=>r.url().endsWith(`/${terminal.id}/status`)&&r.request().method()==="POST");await terminalRow().getByRole("button",{name:"Activate",exact:true}).click();expect((await active).status()).toBe(201);
      expect((await device.request.get(`${api}/api/v1/auth/me`)).status()).toBe(200);
      await page.goto(new URL("/devices",admin).href);const deviceRow=page.getByRole("listitem").filter({hasText:trusted.id});
      const revokeRequested=page.waitForResponse(r=>r.url().endsWith("/security/approvals")&&r.request().method()==="POST");await deviceRow.getByRole("button",{name:"Request approval: Revoke device",exact:true}).click();const revokeApproval=await(await revokeRequested).json();await approve(revokeApproval.id);
      const revoke=deviceRow.getByRole("button",{name:"Revoke device",exact:true});const revoked=page.waitForResponse(r=>r.url().endsWith(`/${trusted.id}/revoke`)&&r.request().method()==="POST");
      // Hold a real live-session row while the HTTP revocation starts. It must
      // wait before taking the audit-chain lock, matching the POS lock order.
      await db.query("BEGIN");await db.query("SELECT id FROM identity.user_sessions WHERE id=$1 FOR UPDATE",[authenticated.me.sessionId]);
      try {
        const probe=new Client({connectionString:process.env.AUTH_POS_DATABASE_URL});await probe.connect();
        try {
          await revoke.click();
          await expect.poll(async()=>Number((await probe.query("SELECT count(*) AS total FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT id FROM identity.user_sessions WHERE device_id=%'")).rows[0].total),{timeout:15000,intervals:[100,250,500]}).toBeGreaterThan(0);
          await probe.query("BEGIN");expect((await probe.query("SELECT sequence FROM identity.audit_chain_heads WHERE scope=$1 FOR UPDATE NOWAIT",["org:"+organization])).rows).toHaveLength(1);
        }
        finally {await probe.query("ROLLBACK");await probe.end();}
      } finally {await db.query("ROLLBACK");}
      expect((await revoked).status()).toBe(201);console.log("TERMINAL_REVOCATION_LOCK_ORDER_PASS");
      expect((await device.request.get(`${api}/api/v1/auth/me`)).status()).toBe(401);expect((await mutate(device,"auth/pair-device",{credential:trusted.credential})).status()).toBe(401);
      expect((await mutate(device,"auth/pair-device",{credential:pairedCredential})).status()).toBe(401);
      expect((await mutate(page,`security/terminals/${terminal.id}/status`,{active:true})).status()).toBe(409);
      expect((await mutate(page,"security/devices",{name:"Forbidden re-enrollment",branchId:branch.id,terminalId:terminal.id})).status()).toBe(409);
      expect((await mutate(page,"pos/shifts",{terminalId:terminal.id,idempotencyKey:randomUUID(),openingFloat:"0"})).status()).toBe(404);
      await setup();await expect(terminalRow().getByRole("button",{name:"Activate",exact:true})).toBeDisabled();await page.screenshot({path:info.outputPath("revoked-terminal.png"),fullPage:true});
      expect((await cashier.request.get(`${api}/api/v1/auth/me`)).status()).toBe(200);
      await page.goto(new URL("/users",admin).href);const staff=page.getByRole("row").filter({hasText:fixture.cashier.email});
      const disableRequested=page.waitForResponse(r=>r.url().endsWith("/security/approvals")&&r.request().method()==="POST");await staff.getByRole("button",{name:"Request approval: Disable user",exact:true}).click();const disableApproval=await(await disableRequested).json();await approve(disableApproval.id);
      const disabled=page.waitForResponse(r=>r.url().endsWith("/disable")&&r.request().method()==="POST");await staff.getByRole("button",{name:"Disable user",exact:true}).click();expect((await disabled).status()).toBe(201);expect((await cashier.request.get(`${api}/api/v1/auth/me`)).status()).toBe(401);
      await cashier.goto(process.env.AUTH_POS_URL!);await expect(cashier).toHaveURL(/\/login/);await cashier.screenshot({path:info.outputPath("disabled-cashier-login.png"),fullPage:true});
      expect((await mutate(cashier,"auth/login",{organization:organizationCode,email:fixture.cashier.email,password:fixture.cashier.password,deviceName:"disabled-security-browser"})).status()).toBe(401);
      const state=(await db.query(`SELECT t.code,t.active,d.paired_at IS NOT NULL AS paired,EXISTS(SELECT 1 FROM identity.user_sessions s WHERE s.device_id=d.id AND s.last_seen_at IS NOT NULL) AS seen,d.revoked_at IS NOT NULL AS revoked FROM public."Terminal" t JOIN identity.trusted_devices d ON d.terminal_id=t.id WHERE t.id=$1`,[terminal.id])).rows[0];expect(state).toEqual({code:"SECURITY02",active:false,paired:true,seen:true,revoked:true});
      expect((await db.query('SELECT active FROM public."User" WHERE id=$1',[fixture.cashier.userId])).rows[0].active).toBe(false);
      expect((await db.query("SELECT count(*)::int AS total FROM identity.user_sessions WHERE user_id=$1 AND revoked_at IS NULL",[fixture.cashier.userId])).rows[0].total).toBe(0);
      expect((await db.query("SELECT count(*)::int AS total FROM retail.shifts WHERE terminal_id=$1",[terminal.id])).rows[0].total).toBe(0);
      const audit=(await db.query("SELECT action,count(*)::int AS total FROM identity.audit_records WHERE target_id=$1 GROUP BY action",[terminal.id])).rows;
      expect(audit).toEqual(expect.arrayContaining([{action:"security.terminal.updated",total:1},{action:"security.terminal.activated",total:1},{action:"security.terminal.deactivated",total:1},{action:"security.terminal.revoked",total:1}]));
      console.log("TERMINAL_SECURITY_POSTGRES_PASS",JSON.stringify(state));
    } finally {await db.end();}
  } finally {
    // Step-up rotates access/refresh cookies. Serial suites must not replay the
    // previous refresh token from their initial storage snapshot.
    await page.context().storageState({path:process.env.AUTH_POS_STATE!});
    await supervisor.storageState({path:process.env.AUTH_POS_SUPERVISOR_STATE!});
    await supervisor.close();await restricted.close();await paired.close();
  }
});
