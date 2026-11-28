import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { z } from "@retail/validation";
import {
  type assignmentSchema,
  type deviceSchema,
  type roleSchema,
  type userSchema,
  type policySchema,
  type branchSchema,
  type branchUpdateSchema,
  type userProfileUpdateSchema,
} from "@retail/validation";
import { AuthService } from "./auth.service.js";
import { Approvals } from "./approvals.js";
import { Passwords } from "./passwords.js";
import { permissionCodes } from "./catalog.js";
import { canAccessBranch, contextOf, type IdentityContext } from "./types.js";
import { opaque, digest } from "./crypto.js";
@Injectable()
export class Management {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(Approvals) private readonly approvals: Approvals,
    @Inject(Passwords) private readonly passwords: Passwords,
  ) {}
  async branches(p: IdentityContext) {
    return this.auth.store.query('SELECT id,"code","name",timezone,active,"createdAt" AS "createdAt" FROM public."Branch" WHERE "organizationId"=$1 ORDER BY code', [p.organizationId]);
  }
  async readiness(p: IdentityContext) {
    const [organization, branches, terminals, users, products, prices, stock] = await Promise.all([
      this.auth.store.query<{ code: string; name: string; currency: string }>('SELECT code,name,currency FROM public."Organization" WHERE id=$1', [p.organizationId]),
      this.auth.store.query<{ count: string }>('SELECT count(*)::text AS count FROM public."Branch" WHERE "organizationId"=$1 AND active=true', [p.organizationId]),
      this.auth.store.query<{ count: string }>('SELECT count(*)::text AS count FROM public."Terminal" WHERE "organizationId"=$1 AND active=true', [p.organizationId]),
      this.auth.store.query<{ count: string }>('SELECT count(*)::text AS count FROM public."User" WHERE "organizationId"=$1 AND active=true', [p.organizationId]),
      this.auth.store.query<{ count: string }>('SELECT count(*)::text AS count FROM retail.products WHERE organization_id=$1 AND active=true', [p.organizationId]),
      this.auth.store.query<{ count: string }>('SELECT count(*)::text AS count FROM retail.prices WHERE organization_id=$1', [p.organizationId]),
      this.auth.store.query<{ count: string }>('SELECT count(*)::text AS count FROM retail.stock WHERE organization_id=$1 AND quantity>0', [p.organizationId]),
    ]);
    const count = (rows: { count: string }[]) => Number(rows[0]?.count ?? 0);
    const checks = [
      { id: "organization", label: "Organization", complete: organization.length === 1 },
      { id: "branches", label: "Branch", complete: count(branches) > 0 },
      { id: "terminals", label: "Terminal", complete: count(terminals) > 0 },
      { id: "staff", label: "Staff", complete: count(users) > 0 },
      { id: "products", label: "Product catalog", complete: count(products) > 0 },
      { id: "prices", label: "Price and tax", complete: count(prices) >= count(products) && count(products) > 0 },
      { id: "opening-stock", label: "Opening stock", complete: count(stock) > 0 },
    ];
    const firstIncomplete = checks.findIndex((check) => !check.complete);
    const next = firstIncomplete === -1 ? null : (checks[firstIncomplete]?.id ?? null);
    return {
      organization: organization[0] ?? null,
      checks,
      readyForPos: firstIncomplete === -1,
      next,
    };
  }
  async createBranch(p: IdentityContext, input: z.infer<typeof branchSchema>, requestId: string) {
    if (!p.globalPermissions.includes("settings.manage")) throw new ForbiddenException("Organization settings permission required");
    return this.auth.store.transaction("branch-create:" + p.organizationId + ":" + input.code, async (tx) => {
      const id = randomUUID();
      try { await tx.query('INSERT INTO public."Branch"(id,"organizationId",code,name,timezone,active,"updatedAt") VALUES($1,$2,$3,$4,$5,$6,now())', [id,p.organizationId,input.code,input.name,input.timezone,input.active]); }
      catch { throw new ConflictException("Branch code already exists"); }
      await this.auth.audit.append(tx, { organizationId:p.organizationId, actorId:p.userId, branchId:id, terminalId:null, requestId }, "organization.branch.create", "branch", id, { code: input.code, name: input.name });
      return { id, code: input.code, name: input.name, timezone: input.timezone, active: input.active };
    });
  }
  async updateBranch(p: IdentityContext, input: z.infer<typeof branchUpdateSchema>, requestId: string) {
    if (!p.globalPermissions.includes("settings.manage")) throw new ForbiddenException("Organization settings permission required");
    return this.auth.store.transaction("branch-update:" + input.id, async (tx) => {
      const existing = await tx.query<{ id: string }>('SELECT id FROM public."Branch" WHERE id=$1 AND "organizationId"=$2 FOR UPDATE', [input.id, p.organizationId]);
      if (!existing[0]) throw new NotFoundException("Branch not found");
      try {
        const rows = await tx.query<{ id: string; code: string; name: string; timezone: string; active: boolean }>('UPDATE public."Branch" SET code=$3,name=$4,timezone=$5,active=$6,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 RETURNING id,code,name,timezone,active', [input.id, p.organizationId, input.code, input.name, input.timezone, input.active]);
        await this.auth.audit.append(tx, { organizationId:p.organizationId, actorId:p.userId, branchId:input.id, terminalId:null, requestId }, "organization.branch.update", "branch", input.id, { code: input.code, name: input.name, active: input.active });
        return rows[0];
      } catch { throw new ConflictException("Branch code already exists"); }
    });
  }
  async users(p: IdentityContext, limit: number, offset: number) {
    return this.auth.store.query(
      'SELECT u.id,u.email,u."displayName" AS "displayName",u.active,u."createdAt" AS "createdAt",COALESCE((SELECT jsonb_agg(jsonb_build_object(\'id\',a.id,\'roleId\',a.role_id,\'role\',r.code,\'branchId\',a.branch_id,\'expiresAt\',a.expires_at)) FROM identity.user_role_assignments a JOIN public."Role" r ON r.id=a.role_id WHERE a.user_id=u.id AND a.revoked_at IS NULL AND ($2::boolean OR a.branch_id=$3)),\'[]\'::jsonb) AS assignments FROM public."User" u WHERE u."organizationId"=$1 AND ($2::boolean OR EXISTS(SELECT 1 FROM identity.user_role_assignments a WHERE a.user_id=u.id AND a.organization_id=$1 AND a.branch_id=$3 AND a.revoked_at IS NULL)) ORDER BY u.id LIMIT $4 OFFSET $5',
      [
        p.organizationId,
        p.globalPermissions.includes("staff.read"),
        p.branchId,
        limit,
        offset,
      ],
    );
  }
  async createUser(
    p: IdentityContext,
    input: z.infer<typeof userSchema>,
    requestId: string,
  ) {
    this.approvals.global(p, "staff.manage");
    const passwordHash = await this.passwords.hash(input.password);
    return this.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.approvals.live(tx, p);
        const [existing] = await tx.query(
          'SELECT id FROM public."User" WHERE "organizationId"=$1 AND lower(email)=$2',
          [p.organizationId, input.email],
        );
        if (existing) throw new ConflictException("Account already exists");
        const id = randomUUID();
        await tx.query(
          'INSERT INTO public."User"(id,"organizationId",email,"displayName",active,"updatedAt") VALUES ($1,$2,$3,$4,true,now())',
          [id, p.organizationId, input.email, input.displayName],
        );
        await tx.query(
          "INSERT INTO identity.user_credentials(user_id,organization_id,password_hash) VALUES ($1,$2,$3)",
          [id, p.organizationId, passwordHash],
        );
        await this.auth.audit.append(
          tx,
          contextOf(p, requestId),
          "security.user.created",
          "user",
          id,
        );
        return {
          id,
          email: input.email,
          displayName: input.displayName,
          active: true,
        };
      },
    );
  }
  async disable(
    p: IdentityContext,
    userId: string,
    approvalId: string,
    requestId: string,
  ) {
    this.approvals.global(p, "staff.manage");
    if (userId === p.userId) throw new ForbiddenException();
    return this.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.approvals.live(tx, p);
        const input = {
          action: "staff.disable" as const,
          targetId: userId,
          branchId: null,
          expiresAt: null,
        };
        const { payload } = await this.approvals.descriptor(tx, p, input);
        const [targetOwner] = await tx.query(
          "SELECT a.id FROM identity.user_role_assignments a JOIN public.\"Role\" r ON r.id=a.role_id WHERE a.user_id=$1 AND a.organization_id=$2 AND a.revoked_at IS NULL AND r.code='system-owner'",
          [userId, p.organizationId],
        );
        if (targetOwner) {
          const owners = await tx.query(
            'SELECT DISTINCT a.user_id FROM identity.user_role_assignments a JOIN public."Role" r ON r.id=a.role_id JOIN public."User" u ON u.id=a.user_id WHERE a.organization_id=$1 AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at>now()) AND r.code=\'system-owner\' AND u.active=true',
            [p.organizationId],
          );
          if (owners.length <= 2)
            throw new ForbiddenException("Maintain at least two active owners");
        }
        const approval = await this.approvals.consume(
          tx,
          p,
          "staff.disable",
          userId,
          null,
          payload,
          approvalId,
        );
        await tx.query(
          'UPDATE public."User" SET active=false,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2',
          [userId, p.organizationId],
        );
        await tx.query(
          "UPDATE identity.user_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL",
          [userId],
        );
        await this.auth.audit.append(
          tx,
          { ...contextOf(p, requestId), approvalId: approval },
          "security.user.disabled",
          "user",
          userId,
        );
        return { disabled: true };
      },
    );
  }
  async updateUserProfile(p: IdentityContext, userId: string, input: z.infer<typeof userProfileUpdateSchema>, requestId: string) {
    this.approvals.global(p, "staff.manage");
    return this.auth.store.transaction("user-profile:" + userId, async (tx) => {
      const existing = await tx.query<{ id: string }>('SELECT id FROM public."User" WHERE id=$1 AND "organizationId"=$2 FOR UPDATE', [userId, p.organizationId]);
      if (!existing[0]) throw new NotFoundException("Staff account not found");
      const duplicate = await tx.query<{ id: string }>('SELECT id FROM public."User" WHERE "organizationId"=$1 AND lower(email)=lower($2) AND id<>$3', [p.organizationId, input.email, userId]);
      if (duplicate[0]) throw new ConflictException("Account email already exists");
      const rows = await tx.query<{ id: string; email: string; displayName: string; active: boolean }>('UPDATE public."User" SET email=$2,"displayName"=$3,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$4 RETURNING id,email,"displayName",active', [userId, input.email, input.displayName, p.organizationId]);
      await this.auth.audit.append(tx, { ...contextOf(p, requestId) }, "security.user.profile.updated", "user", userId, { email: input.email, displayName: input.displayName });
      return rows[0];
    });
  }
  async roles(p: IdentityContext) {
    this.approvals.global(p, "security.roles.read");
    return this.auth.store.query(
      'SELECT r.id,r.code,COALESCE(m.display_name,r.code) AS name,COALESCE(m.system_role,false) AS "systemRole",COALESCE((SELECT jsonb_agg(p.code ORDER BY p.code) FROM public."RolePermission" rp JOIN public."Permission" p ON p.id=rp."permissionId" WHERE rp."roleId"=r.id),\'[]\'::jsonb) AS permissions FROM public."Role" r LEFT JOIN identity.role_metadata m ON m.role_id=r.id WHERE r."organizationId"=$1 ORDER BY r.code',
      [p.organizationId],
    );
  }
  async createRole(
    p: IdentityContext,
    input: z.infer<typeof roleSchema>,
    requestId: string,
  ) {
    this.approvals.global(p, "security.roles.manage");
    if (
      input.permissions.some(
        (code) =>
          !permissionCodes.includes(code as (typeof permissionCodes)[number]) ||
          !p.globalPermissions.includes(code),
      )
    )
      throw new ForbiddenException("Cannot delegate authority you do not hold");
    return this.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.approvals.live(tx, p);
        const [duplicate] = await tx.query(
          'SELECT id FROM public."Role" WHERE "organizationId"=$1 AND code=$2',
          [p.organizationId, input.code],
        );
        if (duplicate) throw new ConflictException();
        const id = randomUUID();
        await tx.query(
          'INSERT INTO public."Role"(id,"organizationId",code) VALUES ($1,$2,$3)',
          [id, p.organizationId, input.code],
        );
        await tx.query(
          "INSERT INTO identity.role_metadata(role_id,display_name,system_role,require_mfa) VALUES ($1,$2,false,true)",
          [id, input.name],
        );
        for (const code of new Set(input.permissions))
          await tx.query(
            'INSERT INTO public."RolePermission"("roleId","permissionId") SELECT $1,id FROM public."Permission" WHERE code=$2',
            [id, code],
          );
        await this.auth.audit.append(
          tx,
          contextOf(p, requestId),
          "security.role.created",
          "role",
          id,
          { count: input.permissions.length },
        );
        return {
          id,
          code: input.code,
          name: input.name,
          permissions: input.permissions,
        };
      },
    );
  }
  async assign(
    p: IdentityContext,
    userId: string,
    input: z.infer<typeof assignmentSchema>,
    requestId: string,
  ) {
    return this.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.approvals.live(tx, p);
        const { payload, branchId } = await this.approvals.descriptor(tx, p, {
          action: "security.role.assign",
          targetId: userId,
          branchId: input.branchId,
          roleId: input.roleId,
          expiresAt: input.expiresAt,
        });
        const approval = await this.approvals.consume(
          tx,
          p,
          "security.role.assign",
          userId,
          branchId,
          payload,
          input.approvalId,
        );
        const id = randomUUID();
        await tx.query(
          "INSERT INTO identity.user_role_assignments(id,organization_id,user_id,role_id,branch_id,expires_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (user_id,role_id,branch_id) DO UPDATE SET revoked_at=NULL,expires_at=excluded.expires_at",
          [
            id,
            p.organizationId,
            userId,
            input.roleId,
            branchId,
            input.expiresAt,
          ],
        );
        await tx.query(
          "UPDATE identity.user_sessions SET revoked_at=now() WHERE user_id=$1 AND organization_id=$2",
          [userId, p.organizationId],
        );
        await this.auth.audit.append(
          tx,
          { ...contextOf(p, requestId), branchId, approvalId: approval },
          "security.role.assigned",
          "user",
          userId,
          {
            roleId: input.roleId,
            grantScope: branchId ? "branch" : "organization",
          },
        );
        return { assigned: true };
      },
    );
  }
  async devices(p: IdentityContext) {
    return this.auth.store.query(
      'SELECT id,owner_id AS "ownerId",branch_id AS "branchId",terminal_id AS "terminalId",name,kind,created_at AS "createdAt",revoked_at AS "revokedAt" FROM identity.trusted_devices WHERE organization_id=$1 AND (owner_id=$2 OR $3::boolean OR (branch_id=$4 AND $5::boolean)) ORDER BY created_at DESC LIMIT 100',
      [
        p.organizationId,
        p.userId,
        p.globalPermissions.includes("security.devices.read"),
        p.branchId,
        p.permissions.includes("security.devices.read"),
      ],
    );
  }
  async register(
    p: IdentityContext,
    input: z.infer<typeof deviceSchema>,
    requestId: string,
  ) {
    if (!canAccessBranch(p, "security.devices.manage", input.branchId))
      throw new ForbiddenException();
    return this.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.approvals.live(tx, p);
        await this.auth.validateBranch(tx, p.organizationId, input.branchId);
        const [terminal] = await tx.query<{id:string;active:boolean}>(
          'SELECT id,active FROM public."Terminal" WHERE id=$1 AND "organizationId"=$2 AND "branchId"=$3',
          [input.terminalId, p.organizationId, input.branchId],
        );
        if (!terminal) throw new NotFoundException();
        const [revoked] = await tx.query("SELECT id FROM identity.trusted_devices WHERE terminal_id=$1 AND revoked_at IS NOT NULL LIMIT 1", [input.terminalId]);
        if (revoked) throw new ConflictException("Terminal identity has been revoked; register a replacement terminal");
        if (!terminal.active) throw new NotFoundException("Active terminal not found");
        const [existing] = await tx.query(
          "SELECT id FROM identity.trusted_devices WHERE terminal_id=$1 AND revoked_at IS NULL",
          [input.terminalId],
        );
        if (existing) throw new ConflictException("Terminal already enrolled");
        const credential = opaque(),
          id = randomUUID();
        await tx.query(
          "INSERT INTO identity.trusted_devices(id,organization_id,owner_id,branch_id,terminal_id,name,kind,token_hash) VALUES ($1,$2,$3,$4,$5,$6,'terminal',$7)",
          [
            id,
            p.organizationId,
            p.userId,
            input.branchId,
            input.terminalId,
            input.name,
            digest(credential),
          ],
        );
        await this.auth.audit.append(
          tx,
          {
            ...contextOf(p, requestId),
            branchId: input.branchId,
            terminalId: input.terminalId,
          },
          "security.device.registered",
          "device",
          id,
        );
        return { id, credential };
      },
    );
  }
  async createTerminal(
    p: IdentityContext,
    branchId: string,
    code: string,
    requestId: string,
  ) {
    if (!canAccessBranch(p, "security.devices.manage", branchId))
      throw new ForbiddenException();
    return this.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.approvals.live(tx, p);
        await this.auth.validateBranch(tx, p.organizationId, branchId);
        const [duplicate] = await tx.query(
          'SELECT id FROM public."Terminal" WHERE "branchId"=$1 AND code=$2',
          [branchId, code],
        );
        if (duplicate) throw new ConflictException();
        const id = randomUUID();
        await tx.query(
          'INSERT INTO public."Terminal"(id,"organizationId","branchId",code,active,"updatedAt") VALUES ($1,$2,$3,$4,true,now())',
          [id, p.organizationId, branchId, code],
        );
        await this.auth.audit.append(
          tx,
          { ...contextOf(p, requestId), branchId, terminalId: id },
          "security.terminal.registered",
          "terminal",
          id,
        );
        return { id, branchId, code };
      },
    );
  }
  async terminals(p: IdentityContext) {
    return this.auth.store.query(
      'SELECT t.id,t."branchId" AS "branchId",t.code,t.active,d.paired_at AS "pairedAt",d.last_seen_at AS "lastSeenAt",(d.revoked_at IS NOT NULL) AS "revoked" FROM public."Terminal" t LEFT JOIN LATERAL (SELECT td.paired_at,td.revoked_at,(SELECT max(s.last_seen_at) FROM identity.user_sessions s WHERE s.device_id=td.id) AS last_seen_at FROM identity.trusted_devices td WHERE td.terminal_id=t.id ORDER BY td.paired_at DESC NULLS LAST LIMIT 1) d ON true WHERE t."organizationId"=$1 AND ($2::boolean OR t."branchId"=$3) ORDER BY t.code LIMIT 100',
      [
        p.organizationId,
        p.globalPermissions.includes("security.devices.read"),
        p.branchId,
      ],
    );
  }
  async updateTerminalStatus(p: IdentityContext, id: string, active: boolean, requestId: string) {
    return this.auth.store.transaction("terminal-status:" + id, async (tx) => {
      await this.approvals.live(tx, p);
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["pos-terminal:" + id]);
      const rows = await tx.query<{ id: string; branch_id: string; active: boolean }>('SELECT id,"branchId" AS branch_id,active FROM public."Terminal" WHERE id=$1 AND "organizationId"=$2 FOR UPDATE', [id, p.organizationId]);
      if (!rows[0]) throw new NotFoundException("Terminal not found");
      if (!canAccessBranch(p, "security.devices.manage", rows[0].branch_id)) throw new ForbiddenException();
      const [revoked] = await tx.query<{ id: string }>("SELECT id FROM identity.trusted_devices WHERE terminal_id=$1 AND revoked_at IS NOT NULL LIMIT 1", [id]);
      if (revoked && active) throw new ConflictException("Revoked terminal credentials cannot be reactivated");
      if (rows[0].active === active) return rows[0];
      if (!active) {
        const [shift] = await tx.query('SELECT id FROM retail.shifts WHERE terminal_id=$1 AND closed_at IS NULL LIMIT 1', [id]);
        if (shift) throw new ConflictException("Close the terminal shift before deactivation");
      }
      const updated = await tx.query<{ id: string; branch_id: string; active: boolean }>('UPDATE public."Terminal" SET active=$2,"updatedAt"=now() WHERE id=$1 RETURNING id,"branchId" AS branch_id,active', [id, active]);
      await this.auth.audit.append(tx, { ...contextOf(p, requestId), branchId: rows[0].branch_id, terminalId: id }, active ? "security.terminal.activated" : "security.terminal.deactivated", "terminal", id, { active });
      return updated[0];
    });
  }
  async updateTerminalCode(p: IdentityContext, id: string, code: string, requestId: string) {
    return this.auth.store.transaction("org:" + p.organizationId, async (tx) => {
      await this.approvals.live(tx, p);
      const [terminal] = await tx.query<{ id: string; branch_id: string; code: string }>('SELECT id,"branchId" AS branch_id,code FROM public."Terminal" WHERE id=$1 AND "organizationId"=$2 FOR UPDATE', [id,p.organizationId]);
      if (!terminal) throw new NotFoundException("Terminal not found");
      if (!canAccessBranch(p,"security.devices.manage",terminal.branch_id)) throw new ForbiddenException();
      if (terminal.code === code) return {id,branchId:terminal.branch_id,code};
      const [duplicate] = await tx.query('SELECT id FROM public."Terminal" WHERE "branchId"=$1 AND code=$2 AND id<>$3', [terminal.branch_id,code,id]);
      if (duplicate) throw new ConflictException("Terminal code already exists in this branch");
      await tx.query('UPDATE public."Terminal" SET code=$2,"updatedAt"=now() WHERE id=$1',[id,code]);
      await this.auth.audit.append(tx,{...contextOf(p,requestId),branchId:terminal.branch_id,terminalId:id},"security.terminal.updated","terminal",id,{previousCode:terminal.code,code});
      return {id,branchId:terminal.branch_id,code};
    });
  }
  async revokeDevice(
    p: IdentityContext,
    id: string,
    approvalId: string,
    requestId: string,
  ) {
    return this.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.approvals.live(tx, p);
        const { payload, branchId } = await this.approvals.descriptor(tx, p, {
          action: "security.device.revoke",
          targetId: id,
          branchId: null,
          expiresAt: null,
        });
        const [device] = await tx.query<{terminal_id:string|null}>("SELECT terminal_id FROM identity.trusted_devices WHERE id=$1 AND organization_id=$2 FOR UPDATE",[id,p.organizationId]);
        if (!device) throw new NotFoundException();
        // Lock live sessions and the terminal before consuming the approval:
        // consumption appends to the audit chain, which POS commands lock last.
        await tx.query("SELECT id FROM identity.user_sessions WHERE device_id=$1 ORDER BY id FOR UPDATE",[id]);
        if (device.terminal_id) await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",["pos-terminal:"+device.terminal_id]);
        const approval = await this.approvals.consume(
          tx,
          p,
          "security.device.revoke",
          id,
          branchId,
          payload,
          approvalId,
        );
        if (device.terminal_id) {
          await tx.query('UPDATE public."Terminal" SET active=false,"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2',[device.terminal_id,p.organizationId]);
          await this.auth.audit.append(tx,{...contextOf(p,requestId),branchId,terminalId:device.terminal_id,approvalId:approval},"security.terminal.revoked","terminal",device.terminal_id,{deviceId:id});
        }
        await tx.query(
          "UPDATE identity.trusted_devices SET revoked_at=now() WHERE id=$1 AND organization_id=$2",
          [id, p.organizationId],
        );
        await tx.query(
          "UPDATE identity.user_sessions SET revoked_at=now() WHERE device_id=$1",
          [id],
        );
        await this.auth.audit.append(
          tx,
          { ...contextOf(p, requestId), branchId, approvalId: approval },
          "security.device.revoked",
          "device",
          id,
        );
        return { revoked: true };
      },
    );
  }
  async revokeOwnDevice(p: IdentityContext, id: string, requestId: string) {
    return this.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        const rows = await tx.query(
          "UPDATE identity.trusted_devices SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1 AND organization_id=$2 AND owner_id=$3 AND kind='browser' RETURNING id",
          [id, p.organizationId, p.userId],
        );
        if (!rows.length) throw new NotFoundException();
        await tx.query(
          "UPDATE identity.user_sessions SET revoked_at=now() WHERE device_id=$1",
          [id],
        );
        await this.auth.audit.append(
          tx,
          contextOf(p, requestId),
          "security.device.self_revoked",
          "device",
          id,
        );
        return { revoked: true };
      },
    );
  }
  async policies(p: IdentityContext) {
    this.approvals.global(p, "security.policies.manage");
    return this.auth.store.query(
      'SELECT action,threshold::text,ttl_seconds AS "ttlSeconds" FROM identity.approval_policies WHERE organization_id=$1 ORDER BY action',
      [p.organizationId],
    );
  }
  async updatePolicy(
    p: IdentityContext,
    input: z.infer<typeof policySchema>,
    requestId: string,
  ) {
    return this.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.approvals.live(tx, p);
        const { payload } = await this.approvals.descriptor(tx, p, {
          action: "security.policy.update",
          targetId: p.organizationId,
          branchId: null,
          expiresAt: null,
          policyAction: input.action,
          threshold: input.threshold,
          ttlSeconds: input.ttlSeconds,
        });
        const approval = await this.approvals.consume(
          tx,
          p,
          "security.policy.update",
          p.organizationId,
          null,
          payload,
          input.approvalId,
        );
        const rows = await tx.query(
          "UPDATE identity.approval_policies SET threshold=$3,ttl_seconds=$4 WHERE organization_id=$1 AND action=$2 RETURNING action",
          [p.organizationId, input.action, input.threshold, input.ttlSeconds],
        );
        if (!rows.length) throw new BadRequestException();
        await this.auth.audit.append(
          tx,
          { ...contextOf(p, requestId), approvalId: approval },
          "security.policy.updated",
          "organization",
          p.organizationId,
          { policyAction: input.action, threshold: input.threshold },
        );
        return { updated: true };
      },
    );
  }
  async audit(p: IdentityContext, limit: number, offset: number) {
    return this.auth.store.query(
      'SELECT id,sequence::text,key_id AS "keyId",actor_id AS "actorId",branch_id AS "branchId",terminal_id AS "terminalId",action,target_type AS "targetType",target_id AS "targetId",occurred_at AS "occurredAt",request_id AS "requestId",approval_id AS "approvalId",metadata,hash,previous_hash AS "previousHash" FROM identity.audit_records WHERE organization_id=$1 AND ($2::boolean OR branch_id=$3) ORDER BY identity.audit_records.sequence DESC LIMIT $4 OFFSET $5',
      [
        p.organizationId,
        p.globalPermissions.includes("security.audit.read"),
        p.branchId,
        limit,
        offset,
      ],
    );
  }
  async revokeAssignment(
    p: IdentityContext,
    id: string,
    approvalId: string,
    requestId: string,
  ) {
    return this.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.approvals.live(tx, p);
        const { payload, branchId } = await this.approvals.descriptor(tx, p, {
          action: "security.role.revoke",
          targetId: id,
          branchId: null,
          expiresAt: null,
        });
        const approval = await this.approvals.consume(
          tx,
          p,
          "security.role.revoke",
          id,
          branchId,
          payload,
          approvalId,
        );
        const [assignment] = await tx.query<{ user_id: string }>(
          "UPDATE identity.user_role_assignments SET revoked_at=now() WHERE id=$1 AND organization_id=$2 RETURNING user_id",
          [id, p.organizationId],
        );
        if (!assignment) throw new NotFoundException();
        await tx.query(
          "UPDATE identity.user_sessions SET revoked_at=now() WHERE user_id=$1",
          [assignment.user_id],
        );
        await this.auth.audit.append(
          tx,
          { ...contextOf(p, requestId), branchId, approvalId: approval },
          "security.role.revoked",
          "assignment",
          id,
        );
        return { revoked: true };
      },
    );
  }
}
