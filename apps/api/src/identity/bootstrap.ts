import "dotenv/config";
import { randomUUID } from "node:crypto";
import { z } from "@retail/validation";
import { password } from "@retail/validation";
import { IdentityStore, type Sql } from "./store.js";
import { Passwords } from "./passwords.js";
import { Audit } from "./audit.js";
import { approvalActions, permissionCodes, roleBlueprints } from "./catalog.js";
import { identityConfig } from "./config.js";
export async function seedIdentity(tx: Sql, organizationId: string) {
  for (const code of permissionCodes)
    await tx.query(
      'INSERT INTO public."Permission"(id,code) VALUES ($1,$2) ON CONFLICT(code) DO NOTHING',
      [randomUUID(), code],
    );
  for (const role of roleBlueprints) {
    const [row] = await tx.query<{ id: string }>(
      'INSERT INTO public."Role"(id,"organizationId",code) VALUES ($1,$2,$3) ON CONFLICT ("organizationId",code) DO UPDATE SET code=excluded.code RETURNING id',
      [randomUUID(), organizationId, role.code],
    );
    if (!row) throw new Error("Role seed failed");
    await tx.query(
      "INSERT INTO identity.role_metadata(role_id,display_name,system_role,require_mfa) VALUES ($1,$2,true,$3) ON CONFLICT(role_id) DO UPDATE SET display_name=excluded.display_name,system_role=true,require_mfa=excluded.require_mfa",
      [row.id, role.name, role.mfa],
    );
    await tx.query('DELETE FROM public."RolePermission" WHERE "roleId"=$1', [
      row.id,
    ]);
    for (const permission of role.permissions)
      await tx.query(
        'INSERT INTO public."RolePermission"("roleId","permissionId") SELECT $1,id FROM public."Permission" WHERE code=$2',
        [row.id, permission],
      );
  }
  for (const action of approvalActions)
    await tx.query(
      "INSERT INTO identity.approval_policies(organization_id,action) VALUES ($1,$2) ON CONFLICT DO NOTHING",
      [organizationId, action],
    );
}
async function bootstrap() {
  identityConfig();
  const config = z
    .object({
      BOOTSTRAP_ORG_CODE: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/),
      BOOTSTRAP_ORG_NAME: z.string().min(1).max(200),
      BOOTSTRAP_OWNER_EMAIL: z.email(),
      BOOTSTRAP_OWNER_PASSWORD: password,
      BOOTSTRAP_SECOND_OWNER_EMAIL: z.email(),
      BOOTSTRAP_SECOND_OWNER_PASSWORD: password,
    })
    .parse(process.env);
  if (
    config.BOOTSTRAP_OWNER_EMAIL.toLowerCase() ===
    config.BOOTSTRAP_SECOND_OWNER_EMAIL.toLowerCase()
  )
    throw new Error("Distinct owners required");
  const db = new IdentityStore();
  try {
    const passwords = new Passwords();
    const hashes = await Promise.all([
      passwords.hash(config.BOOTSTRAP_OWNER_PASSWORD),
      passwords.hash(config.BOOTSTRAP_SECOND_OWNER_PASSWORD),
    ]);
    const audit = new Audit(db);
    await db.transaction(
      "bootstrap:" + config.BOOTSTRAP_ORG_CODE,
      async (tx) => {
        let [organization] = await tx.query<{ id: string }>(
          'SELECT id FROM public."Organization" WHERE code=$1 FOR UPDATE',
          [config.BOOTSTRAP_ORG_CODE],
        );
        if (!organization) {
          organization = { id: randomUUID() };
          await tx.query(
            'INSERT INTO public."Organization"(id,code,name,"updatedAt") VALUES ($1,$2,$3,now())',
            [
              organization.id,
              config.BOOTSTRAP_ORG_CODE,
              config.BOOTSTRAP_ORG_NAME,
            ],
          );
        }
        const [existing] = await tx.query(
          "SELECT user_id FROM identity.user_credentials WHERE organization_id=$1 LIMIT 1",
          [organization.id],
        );
        if (existing) throw new Error("Organization is already provisioned");
        await seedIdentity(tx, organization.id);
        const [role] = await tx.query<{ id: string }>(
          'SELECT id FROM public."Role" WHERE "organizationId"=$1 AND code=\'system-owner\'',
          [organization.id],
        );
        if (!role) throw new Error("Owner role missing");
        for (const [index, email] of [
          config.BOOTSTRAP_OWNER_EMAIL,
          config.BOOTSTRAP_SECOND_OWNER_EMAIL,
        ].entries()) {
          const id = randomUUID();
          await tx.query(
            'INSERT INTO public."User"(id,"organizationId",email,"displayName","updatedAt") VALUES ($1,$2,$3,$4,now())',
            [id, organization.id, email.toLowerCase(), email.split("@")[0]],
          );
          await tx.query(
            "INSERT INTO identity.user_credentials(user_id,organization_id,password_hash) VALUES ($1,$2,$3)",
            [id, organization.id, hashes[index]],
          );
          await tx.query(
            "INSERT INTO identity.user_role_assignments(id,organization_id,user_id,role_id) VALUES ($1,$2,$3,$4)",
            [randomUUID(), organization.id, id, role.id],
          );
          await audit.append(
            tx,
            {
              organizationId: organization.id,
              actorId: id,
              branchId: null,
              terminalId: null,
              requestId: randomUUID(),
            },
            "security.owner.bootstrap",
            "user",
            id,
          );
        }
      },
    );
    console.log(
      "Provisioned two owners and the required reference roles. Each owner must enroll MFA.",
    );
  } finally {
    await db.onModuleDestroy();
  }
}
if (process.argv[1]?.endsWith("bootstrap.ts"))
  bootstrap().catch(() => {
    console.error(
      "Bootstrap failed. Verify explicit inputs, database state and security configuration.",
    );
    process.exitCode = 1;
  });
