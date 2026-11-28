import "dotenv/config";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { IdentityStore } from "./store.js";
import { Passwords } from "./passwords.js";
import { sealWithKeyring, totpSecret } from "./crypto.js";
import { identityConfig } from "./config.js";
import { mfaKeyring } from "./keyrings.js";
import { seedIdentity } from "./bootstrap.js";

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
};

async function main() {
  const orgCode = required("BOOTSTRAP_ORG_CODE");
  const databaseUrl = required("DATABASE_URL");
  if (process.env.NODE_ENV !== "test" || !orgCode.startsWith("p0-03a-") || !/retail_test(?:\?|$)/.test(databaseUrl))
    throw new Error("Native identity provisioning is restricted to the disposable p0-03a test database");
  const output = required("NATIVE_FIXTURE_FILE");
  const db = new IdentityStore();
  const passwords = new Passwords();
  try {
    const result = await db.transaction("native-provision:" + orgCode, async (tx) => {
      const [org] = await tx.query<{ id: string }>('SELECT id FROM public."Organization" WHERE code=$1', [orgCode]);
      if (!org) throw new Error("Bootstrap organization is missing");
      const [role] = await tx.query<{ id: string }>('INSERT INTO public."Role"(id,"organizationId",code) VALUES($1,$2,$3) ON CONFLICT ("organizationId",code) DO UPDATE SET code=excluded.code RETURNING id', [randomUUID(), org.id, "native-test-admin"]);
      if (!role) throw new Error("Native test role provisioning failed");
      // The disposable administrator must possess cashier catalog/price permissions
      // before production anti-escalation rules allow it to grant a cashier role.
      for (const permission of ["catalog.read", "pricing.read", "pos.price_overrides.create", "finance.periods.manage"]) await tx.query('INSERT INTO public."RolePermission"("roleId","permissionId") SELECT $1,id FROM public."Permission" WHERE code=$2 ON CONFLICT DO NOTHING', [role.id, permission]);
      for (const permission of ["purchases.read", "purchases.approve.high", "finance.post", "finance.payments.authorize", "finance.payments.record", "warehouse.read", "inventory.read", "warehouse.transfers.approve"]) await tx.query('INSERT INTO public."RolePermission"("roleId","permissionId") SELECT $1,id FROM public."Permission" WHERE code=$2 ON CONFLICT DO NOTHING', [role.id, permission]);
      await tx.query("INSERT INTO identity.role_metadata(role_id,display_name,system_role,require_mfa) VALUES($1,$2,false,true) ON CONFLICT(role_id) DO UPDATE SET require_mfa=true", [role.id, "Native Test Administrator"]);
      for (const permission of ["settings.manage", "staff.read", "staff.manage", "security.roles.read", "security.roles.manage", "security.approvals.request", "security.approvals.approve", "security.devices.read", "security.devices.manage", "security.audit.read", "security.audit.verify", "purchases.manage", "purchases.approve", "warehouse.transfers.create", "inventory.adjust", "pos.sales.create", "pos.sales.read", "pos.refunds.create", "pos.voids.create", "reports.read", "finance.read"]) await tx.query('INSERT INTO public."RolePermission"("roleId","permissionId") SELECT $1,id FROM public."Permission" WHERE code=$2 ON CONFLICT DO NOTHING', [role.id, permission]);
      const admins = [];
      for (const [kind, label] of [["requester", "Native Requester"], ["approver", "Native Approver"], ["reviewer2", "Native Reviewer 2"], ["cashier", "Native Disabled Cashier"], ["staffLimited", "Native Staff Permission Boundary"], ["cashier2", "Native Second Terminal Cashier"]] as const) {
        const userId = randomUUID(), email = `native-${kind}-${randomUUID()}@p0-03a.test`, password = `NativeAdmin_${randomUUID().replaceAll("-", "")}`, secret = totpSecret();
        await tx.query('INSERT INTO public."User"(id,"organizationId",email,"displayName",active,"updatedAt") VALUES($1,$2,$3,$4,true,now())', [userId, org.id, email, label]);
        await tx.query("INSERT INTO identity.user_credentials(user_id,organization_id,password_hash) VALUES($1,$2,$3)", [userId, org.id, await passwords.hash(password)]);
        const assignedRole = ["cashier","cashier2","staffLimited"].includes(kind) ? (await tx.query<{ id: string }>('SELECT id FROM public."Role" WHERE "organizationId"=$1 AND code=\'cashier\'', [org.id]))[0] : role;
        if (!assignedRole) throw new Error("Native cashier role provisioning failed");
        await tx.query("INSERT INTO identity.user_role_assignments(id,organization_id,user_id,role_id,branch_id) VALUES($1,$2,$3,$4,NULL)", [randomUUID(), org.id, userId, assignedRole.id]);
        await tx.query("INSERT INTO identity.mfa_credentials(user_id,organization_id,encrypted_secret,enabled_at) VALUES($1,$2,$3,now())", [userId, org.id, sealWithKeyring(mfaKeyring(identityConfig()), userId, secret)]);
        admins.push({ userId, email, password, secret });
      }
      return { ...admins[0], requester: admins[0], approver: admins[1], reviewer2: admins[2], cashier: admins[3], staffLimited: admins[4], cashier2: admins[5] };
    });
    let companyB: { organizationCode: string; userId: string; email: string; password: string; secret: string } | undefined;
    if (process.env.NATIVE_ACCEPTANCE_MULTI_ORG === "1") {
      const bCode = `${orgCode}-b`;
      const bPassword = `NativeCompanyB_${randomUUID().replaceAll("-", "")}`;
      const bSecret = totpSecret();
      const bEmail = `company-b-${randomUUID()}@p0-03a.test`;
      const bUserId = randomUUID();
      await db.transaction("native-provision-company-b:" + bCode, async (tx) => {
        const organizationId = randomUUID();
        await tx.query('INSERT INTO public."Organization"(id,code,name,"updatedAt") VALUES($1,$2,$3,now())', [organizationId, bCode, "P0 Native Company B"]);
        await seedIdentity(tx, organizationId);
        const [role] = await tx.query<{ id: string }>('SELECT id FROM public."Role" WHERE "organizationId"=$1 AND code=\'system-owner\'', [organizationId]);
        if (!role) throw new Error("Company B owner role provisioning failed");
        await tx.query('INSERT INTO public."User"(id,"organizationId",email,"displayName",active,"updatedAt") VALUES($1,$2,$3,$4,true,now())', [bUserId, organizationId, bEmail, "Company B Owner"]);
        await tx.query("INSERT INTO identity.user_credentials(user_id,organization_id,password_hash) VALUES($1,$2,$3)", [bUserId, organizationId, await passwords.hash(bPassword)]);
        await tx.query("INSERT INTO identity.user_role_assignments(id,organization_id,user_id,role_id) VALUES($1,$2,$3,$4)", [randomUUID(), organizationId, bUserId, role.id]);
        await tx.query("INSERT INTO identity.mfa_credentials(user_id,organization_id,encrypted_secret,enabled_at) VALUES($1,$2,$3,now())", [bUserId, organizationId, sealWithKeyring(mfaKeyring(identityConfig()), bUserId, bSecret)]);
      });
      companyB = { organizationCode: bCode, userId: bUserId, email: bEmail, password: bPassword, secret: bSecret };
    }
    writeFileSync(output, JSON.stringify({ ...result, companyB }), { mode: 0o600 });
  } finally { await db.onModuleDestroy(); }
}
void main().catch((error) => { console.error(error instanceof Error ? error.message : "Native provisioning failed"); process.exitCode = 1; });
