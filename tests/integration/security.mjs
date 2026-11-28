// Runs real PostgreSQL/Redis/Nest HTTP flows. Never points fixtures at a non-test database.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
const databaseUrl = process.env.SECURITY_TEST_DATABASE_URL;
const redisUrl = process.env.SECURITY_TEST_REDIS_URL;
if (
  !databaseUrl ||
  !redisUrl ||
  !new URL(databaseUrl).pathname.toLowerCase().includes("security_test")
) {
  console.error(
    "BLOCKED: configure a disposable SECURITY_TEST_DATABASE_URL (database name must include security_test) and SECURITY_TEST_REDIS_URL.",
  );
  process.exit(2);
}
process.env.DATABASE_URL = databaseUrl;
process.env.REDIS_URL = redisUrl;
process.env.NODE_ENV = "test";
for (const name of [
  "IDENTITY_CSRF_KEY",
  "IDENTITY_MFA_KEY",
  "IDENTITY_AUDIT_KEY",
])
  process.env[name] = randomBytes(32).toString("hex");
process.env.ARGON_MEMORY_KIB = "19456";
process.env.ARGON_ITERATIONS = "2";
process.env.CORS_ORIGINS = "http://localhost:5173";
delete process.env.SMTP_HOST;
delete process.env.MAIL_FROM;
const port = String(31000 + Math.floor(Math.random() * 1000));
process.env.PORT = port;
const migration = spawnSync("pnpm", ["db:migrate"], {
  shell: process.platform === "win32",
  env: process.env,
  encoding: "utf8",
  timeout: 60000,
});
if (migration.status !== 0) {
  console.error(
    "Migration exit: " +
      String(migration.status) +
      " " +
      (migration.error?.code ?? "") +
      " " +
      ((migration.stderr ?? "") + (migration.stdout ?? ""))
        .replaceAll(databaseUrl, "[TEST_DATABASE]")
        .slice(-2500),
  );
  console.error(
    "FAIL: test database migration did not complete. Run db:migrate against the disposable database for diagnostics.",
  );
  process.exit(1);
}
const require = createRequire(
  new URL("../../apps/api/package.json", import.meta.url),
);
const { Client } = require("pg");
const { IdentityStore } = await import("../../apps/api/dist/identity/store.js");
const { Passwords } = await import("../../apps/api/dist/identity/passwords.js");
const { seedIdentity } =
  await import("../../apps/api/dist/identity/bootstrap.js");
const { totpSecret, totp, seal, mac } =
  await import("../../apps/api/dist/identity/crypto.js");
const store = new IdentityStore();
const sql = new Client({
  connectionString: databaseUrl,
  connectionTimeoutMillis: 5000,
});
await sql.connect();
const suffix = randomBytes(6).toString("hex");
const password = "Test-" + randomBytes(24).toString("base64url");
const hash = await new Passwords().hash(password);
const orgA = randomUUID(),
  orgB = randomUUID(),
  branchA = randomUUID(),
  branchB = randomUUID();
const users = {
  ownerA: { id: randomUUID(), org: orgA, role: "system-owner", branch: null },
  ownerB: { id: randomUUID(), org: orgA, role: "system-owner", branch: null },
  foreign: { id: randomUUID(), org: orgB, role: "system-owner", branch: null },
  cashier: { id: randomUUID(), org: orgA, role: "cashier", branch: branchA },
  manager: {
    id: randomUUID(),
    org: orgA,
    role: "branch-manager",
    branch: branchA,
  },
  branchB: { id: randomUUID(), org: orgA, role: "cashier", branch: branchB },
  lockout: { id: randomUUID(), org: orgA, role: "cashier", branch: branchA },
};
await store.transaction("integration:" + suffix, async (tx) => {
  for (const [id, code] of [
    [orgA, "SEC_A_" + suffix],
    [orgB, "SEC_B_" + suffix],
  ]) {
    await tx.query(
      'INSERT INTO public."Organization"(id,code,name,"updatedAt") VALUES($1,$2,$2,now())',
      [id, code],
    );
    await seedIdentity(tx, id);
  }
  for (const [id, code] of [
    [branchA, "A"],
    [branchB, "B"],
  ])
    await tx.query(
      'INSERT INTO public."Branch"(id,"organizationId",code,name,"updatedAt") VALUES($1,$2,$3,$3,now())',
      [id, orgA, code],
    );
  for (const [name, user] of Object.entries(users)) {
    user.email = name + "+" + suffix + "@example.invalid";
    user.secret = totpSecret();
    user.recovery = Array.from({ length: 5 }, () =>
      randomBytes(16).toString("base64url"),
    );
    await tx.query(
      'INSERT INTO public."User"(id,"organizationId",email,"displayName","updatedAt") VALUES($1,$2,$3,$4,now())',
      [user.id, user.org, user.email, name],
    );
    await tx.query(
      "INSERT INTO identity.user_credentials(user_id,organization_id,password_hash) VALUES($1,$2,$3)",
      [user.id, user.org, hash],
    );
    const [role] = await tx.query(
      'SELECT id FROM public."Role" WHERE "organizationId"=$1 AND code=$2',
      [user.org, user.role],
    );
    await tx.query(
      "INSERT INTO identity.user_role_assignments(id,organization_id,user_id,role_id,branch_id) VALUES($1,$2,$3,$4,$5)",
      [randomUUID(), user.org, user.id, role.id, user.branch],
    );
    if (user.role !== "cashier") {
      await tx.query(
        "INSERT INTO identity.mfa_credentials(user_id,organization_id,encrypted_secret,enabled_at) VALUES($1,$2,$3,now())",
        [
          user.id,
          user.org,
          seal(process.env.IDENTITY_MFA_KEY, user.id, user.secret),
        ],
      );
      for (const code of user.recovery)
        await tx.query(
          "INSERT INTO identity.recovery_codes(id,user_id,code_hash) VALUES($1,$2,$3)",
          [
            randomUUID(),
            user.id,
            mac(
              process.env.IDENTITY_MFA_KEY,
              "recovery:" + user.id + ":" + code,
            ),
          ],
        );
    }
  }
});
const child = spawn(process.execPath, ["apps/api/dist/main.js"], {
  env: process.env,
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
let serverOutput = "";
child.stdout.on("data", (chunk) => {
  serverOutput += chunk;
});
child.stderr.on("data", (chunk) => {
  serverOutput += chunk;
});
const base = "http://127.0.0.1:" + port;
let lastRequest = "";
class Browser {
  cookies = new Map();
  async request(path, method = "GET", body, options = {}) {
    let csrf;
    if (method !== "GET" && !options.noCsrf) {
      const response = await this.request("/auth/csrf");
      csrf = response.body.csrfToken;
    }
    const response = await fetch(base + "/api/v1" + path, {
      method,
      headers: {
        cookie: [...this.cookies]
          .map(([name, value]) => name + "=" + value)
          .join("; "),
        ...(method === "GET"
          ? {}
          : {
              origin: options.origin ?? "http://localhost:5173",
              "content-type": "application/json",
              ...(csrf ? { "x-csrf-token": csrf } : {}),
            }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const setCookies = response.headers.getSetCookie();
    for (const item of setCookies) {
      const first = item.split(";")[0],
        i = first.indexOf("=");
      const name = first.slice(0, i),
        value = first.slice(i + 1);
      if (value) this.cookies.set(name, value);
      else this.cookies.delete(name);
    }
    lastRequest = `${method} ${path} -> ${response.status}`;
    return { status: response.status, body: await response.json(), setCookies };
  }
}
async function login(name, recovery = false) {
  const user = users[name],
    browser = new Browser();
  browser.cookies.set("retail_session", "attacker-chosen-session");
  const result = await browser.request("/auth/login", "POST", {
    organization: user.org === orgA ? "SEC_A_" + suffix : "SEC_B_" + suffix,
    email: user.email,
    password,
    branchId: user.branch,
    deviceName: "integration browser",
  });
  assert.equal(result.status, 200, "valid password login");
  if (result.body.mfaRequired) {
    const code = recovery
      ? user.recovery.shift()
      : totp(user.secret, Math.floor(Date.now() / 30000));
    const challenge = await browser.request("/auth/mfa/challenge", "POST", {
      code,
    });
    assert.equal(challenge.status, 200, "MFA challenge");
    assert.ok(
      challenge.setCookies.some(
        (value) =>
          value.includes("HttpOnly") && value.includes("SameSite=Strict"),
      ),
    );
  }
  assert.ok(
    browser.cookies.get("retail_session") !== "attacker-chosen-session",
    "session fixation prevented",
  );
  const me = await browser.request("/auth/me");
  assert.equal(me.status, 200);
  return { browser, me: me.body };
}
try {
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const response = await fetch(base + "/api/v1/health/ready");
      if (response.status === 200) {
        ready = true;
        break;
      }
    } catch {}
    if (child.exitCode !== null) break;
    await delay(250);
  }
  if (!ready) {
    const safe = serverOutput.split("\n").flatMap((line) => {
      try {
        const value = JSON.parse(line);
        return [
          {
            code: value.code,
            errorType: value.errorType,
            dependencyCode: value.dependencyCode,
            reason: value.reason,
            port: value.port,
          },
        ];
      } catch {
        return [];
      }
    });
    console.error(
      "Safe server startup diagnostics: " +
        JSON.stringify(safe) +
        " exit=" +
        String(child.exitCode),
    );
  }
  assert.ok(ready, "API readiness with real dependencies");
  let owner = await login("ownerA");
  const other = await login("ownerB");
  const foreign = await login("foreign");
  const cashier = await login("cashier");
  const manager = await login("manager");
  assert.equal(
    (
      await owner.browser.request(
        "/auth/sessions/" + other.me.sessionId + "/revoke",
        "POST",
        {},
      )
    ).status,
    404,
    "same-tenant session IDOR denied",
  );
  assert.equal(
    (
      await owner.browser.request(
        "/auth/sessions/" + foreign.me.sessionId + "/revoke",
        "POST",
        {},
      )
    ).status,
    404,
    "cross-tenant IDOR denied",
  );
  assert.equal(
    (
      await cashier.browser.request("/security/roles", "POST", {
        code: "escalated",
        name: "Forbidden",
        permissions: ["security.roles.manage"],
      })
    ).status,
    403,
    "privilege escalation denied",
  );
  assert.equal(
    (
      await manager.browser.request("/security/devices", "POST", {
        name: "cross-branch",
        branchId: branchB,
        terminalId: randomUUID(),
      })
    ).status,
    403,
    "cross-branch mutation denied",
  );
  const staff = await manager.browser.request("/security/users");
  assert.equal(staff.status, 200);
  assert.ok(
    !staff.body.some(
      (row) => row.id === users.branchB.id || row.id === users.foreign.id,
    ),
    "branch-scoped object list",
  );
  assert.equal(
    (
      await owner.browser.request(
        "/security/users",
        "POST",
        {},
        { noCsrf: true },
      )
    ).status,
    403,
    "CSRF required",
  );
  assert.equal(
    (
      await owner.browser.request(
        "/security/users",
        "POST",
        {},
        { origin: "https://attacker.example" },
      )
    ).status,
    403,
    "cross-origin CSRF denied",
  );
  const anonymous = new Browser();
  for (let i = 0; i < 5; i++)
    assert.equal(
      (
        await anonymous.request("/auth/login", "POST", {
          organization: "SEC_A_" + suffix,
          email: users.lockout.email,
          password: "incorrect",
          branchId: branchA,
        })
      ).status,
      401,
    );
  assert.equal(
    (
      await anonymous.request("/auth/login", "POST", {
        organization: "SEC_A_" + suffix,
        email: users.lockout.email,
        password,
        branchId: branchA,
      })
    ).status,
    401,
    "lockout persists across correct password attempts",
  );
  const oldCookies = new Map(owner.browser.cookies);
  assert.equal(
    (await owner.browser.request("/auth/refresh", "POST", {})).status,
    200,
  );
  assert.ok(
    oldCookies.get("retail_refresh") !==
      owner.browser.cookies.get("retail_refresh"),
    "refresh rotation",
  );
  const replay = new Browser();
  replay.cookies = oldCookies;
  assert.equal(
    (await replay.request("/auth/refresh", "POST", {})).status,
    401,
    "refresh replay rejected",
  );
  assert.equal(
    (await owner.browser.request("/auth/me")).status,
    401,
    "replayed refresh revokes the family",
  );
  owner = await login("ownerA", true);
  const request = await owner.browser.request("/security/approvals", "POST", {
    action: "staff.disable",
    targetId: users.cashier.id,
    branchId: null,
  });
  assert.equal(request.status, 201);
  const approvalId = request.body.id;
  assert.equal(
    (
      await owner.browser.request(
        "/security/approvals/" + approvalId + "/decision",
        "POST",
        { approve: true },
      )
    ).status,
    403,
    "self-approval denied",
  );
  assert.equal(
    (
      await owner.browser.request(
        "/security/users/" + users.cashier.id + "/disable",
        "POST",
        { approvalId },
      )
    ).status,
    403,
    "pending approval cannot be consumed",
  );
  assert.equal(
    (
      await other.browser.request(
        "/security/approvals/" + approvalId + "/decision",
        "POST",
        { approve: true },
      )
    ).status,
    201,
  );
  assert.equal(
    (
      await owner.browser.request(
        "/security/users/" + users.branchB.id + "/disable",
        "POST",
        { approvalId },
      )
    ).status,
    403,
    "approval target substitution denied",
  );
  assert.equal(
    (
      await owner.browser.request(
        "/security/users/" + users.cashier.id + "/disable",
        "POST",
        { approvalId },
      )
    ).status,
    201,
  );
  assert.equal(
    (await cashier.browser.request("/auth/me")).status,
    401,
    "disabling user revokes existing sessions",
  );
  const terminal = await owner.browser.request("/security/terminals", "POST", {
    branchId: branchA,
    code: "T_" + suffix,
  });
  assert.equal(terminal.status, 201);
  const device = await owner.browser.request("/security/devices", "POST", {
    name: "test terminal",
    branchId: branchA,
    terminalId: terminal.body.id,
  });
  assert.equal(device.status, 201);
  const paired = new Browser();
  assert.equal(
    (
      await paired.request("/auth/pair-device", "POST", {
        credential: device.body.credential,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await new Browser().request("/auth/pair-device", "POST", {
        credential: device.body.credential,
      })
    ).status,
    401,
    "enrollment transfer is single-use",
  );
  const audit = await owner.browser.request("/security/audit/verify");
  assert.equal(audit.status, 200);
  assert.equal(audit.body.valid, true, "audit chain verifies");
  await assert.rejects(
    sql.query(
      "UPDATE identity.audit_records SET target_id=$1 WHERE organization_id=$2",
      ["changed", orgA],
    ),
    "database prevents audit modification",
  );
  const records = await sql.query(
    "SELECT metadata FROM identity.audit_records WHERE organization_id=$1",
    [orgA],
  );
  assert.ok(
    !JSON.stringify(records.rows).includes(password),
    "no passwords in audit metadata",
  );
  assert.equal(
    (await owner.browser.request("/auth/logout", "POST", {})).status,
    200,
  );
  assert.equal(
    (await owner.browser.request("/auth/me")).status,
    401,
    "logout revokes session",
  );
  console.log(
    "PASS: real HTTP/SQL authentication, MFA, CSRF, fixation, refresh replay, IDOR, cross-branch scope, escalation, lockout, dual-control approval, device pairing, append-only audit and logout checks",
  );
} catch (error) {
  console.error("Last security request:", lastRequest);
  if (error instanceof Error) console.error(error.stack?.split("\n").filter(line => line.includes("security.mjs:")).join("\n"));
  console.error(
    "FAIL: " +
      (error instanceof Error ? error.message : "security integration failure"),
  );
  if (serverOutput.includes("BOOTSTRAP_FAILED"))
    console.error(
      "API bootstrap failed; inspect dependency/configuration readiness.",
    );
  process.exitCode = 1;
} finally {
  child.kill();
  await sql.end();
  await store.onModuleDestroy();
}
