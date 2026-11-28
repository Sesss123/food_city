import { canAccessBranch } from "./types.js";
import { canApprove } from "./approval-policy.js";
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { ApprovalRequestInput } from "@retail/validation";
import { AuthService } from "./auth.service.js";
import { type Sql } from "./store.js";
import { canonical, digest, equal, money } from "./crypto.js";
import { approvalActions, securityActions } from "./catalog.js";
import { contextOf, effectiveGrants, type IdentityContext } from "./types.js";
interface Approval extends Record<string, unknown> {
  id: string;
  organization_id: string;
  requester_id: string;
  requester_session_id: string;
  approver_id: string | null;
  approver_session_id: string | null;
  branch_id: string | null;
  action: string;
  target_id: string;
  payload_hash: string;
  amount: string;
  expires_at: Date;
  status: string;
}
export function approvalDigest(
  action: string,
  targetId: string,
  branchId: string | null,
  amount: string,
  payload: unknown,
) {
  return digest(
    canonical({
      action,
      targetId,
      branchId,
      amount: money(amount).toString(),
      payload,
    }),
  );
}
@Injectable()
export class Approvals {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}
  global(context: IdentityContext, permission: string) {
    if (!context.globalPermissions.includes(permission))
      throw new ForbiddenException();
  }
  async descriptor(tx: Sql, p: IdentityContext, input: ApprovalRequestInput) {
    let payload: Record<string, unknown>;
    let branchId = input.branchId;
    if (input.action === "staff.disable") {
      this.global(p, "staff.manage");
      const [user] = await tx.query(
        'SELECT id FROM public."User" WHERE id=$1 AND "organizationId"=$2 AND active=true',
        [input.targetId, p.organizationId],
      );
      if (!user) throw new NotFoundException();
      if (input.targetId === p.userId) throw new ForbiddenException();
      branchId = null;
      payload = { userId: input.targetId, active: false };
    } else if (input.action === "security.device.revoke") {
      const [device] = await tx.query<{
        branch_id: string | null;
        revoked_at: Date | null;
      }>(
        "SELECT branch_id,revoked_at FROM identity.trusted_devices WHERE id=$1 AND organization_id=$2",
        [input.targetId, p.organizationId],
      );
      if (!device) throw new NotFoundException();
      if (!canAccessBranch(p, "security.devices.manage", device.branch_id))
        throw new ForbiddenException();
      if (device.revoked_at) throw new BadRequestException();
      branchId = device.branch_id;
      payload = { deviceId: input.targetId, revoked: true };
    } else if (input.action === "security.role.assign") {
      this.global(p, "security.roles.manage");
      if (!input.roleId || input.targetId === p.userId)
        throw new ForbiddenException();
      const [user] = await tx.query(
        'SELECT id FROM public."User" WHERE id=$1 AND "organizationId"=$2',
        [input.targetId, p.organizationId],
      );
      const [role] = await tx.query<{ id: string; code: string }>(
        'SELECT id,code FROM public."Role" WHERE id=$1 AND "organizationId"=$2',
        [input.roleId, p.organizationId],
      );
      if (!user || !role) throw new NotFoundException();
      if (
        role.code === "system-owner" &&
        (input.branchId !== null || input.expiresAt !== null)
      )
        throw new ForbiddenException(
          "Owner assignments must be permanent and organization scoped",
        );
      await this.auth.validateBranch(tx, p.organizationId, input.branchId);
      const permissions = await tx.query<{ code: string }>(
        'SELECT p.code FROM public."RolePermission" rp JOIN public."Permission" p ON p.id=rp."permissionId" WHERE rp."roleId"=$1',
        [input.roleId],
      );
      if (permissions.some((row) => !p.globalPermissions.includes(row.code)))
        throw new ForbiddenException(
          "Cannot delegate authority you do not hold",
        );
      if (input.expiresAt && Date.parse(input.expiresAt) <= Date.now())
        throw new BadRequestException();
      payload = {
        userId: input.targetId,
        roleId: input.roleId,
        branchId: input.branchId,
        expiresAt: input.expiresAt,
      };
    } else if (input.action === "security.role.revoke") {
      this.global(p, "security.roles.manage");
      const [assignment] = await tx.query<{
        user_id: string;
        role_id: string;
        branch_id: string | null;
        code: string;
      }>(
        'SELECT a.user_id,a.role_id,a.branch_id,r.code FROM identity.user_role_assignments a JOIN public."Role" r ON r.id=a.role_id WHERE a.id=$1 AND a.organization_id=$2 AND a.revoked_at IS NULL',
        [input.targetId, p.organizationId],
      );
      if (!assignment) throw new NotFoundException();
      if (assignment.user_id === p.userId)
        throw new ForbiddenException("Cannot change your own authority");
      if (assignment.code === "system-owner") {
        const owners = await tx.query(
          'SELECT DISTINCT a.user_id FROM identity.user_role_assignments a JOIN public."Role" r ON r.id=a.role_id JOIN public."User" u ON u.id=a.user_id WHERE a.organization_id=$1 AND r.code=\'system-owner\' AND a.revoked_at IS NULL AND u.active=true AND (a.expires_at IS NULL OR a.expires_at>now())',
          [p.organizationId],
        );
        if (owners.length <= 2)
          throw new ForbiddenException("Maintain two active owners");
      }
      branchId = assignment.branch_id;
      payload = {
        assignmentId: input.targetId,
        userId: assignment.user_id,
        roleId: assignment.role_id,
        revoked: true,
      };
    } else {
      this.global(p, "security.policies.manage");
      if (
        input.targetId !== p.organizationId ||
        !input.policyAction ||
        !approvalActions.includes(input.policyAction) ||
        input.threshold === undefined ||
        input.ttlSeconds === undefined
      )
        throw new BadRequestException();
      if (
        securityActions.includes(
          input.policyAction as (typeof securityActions)[number],
        ) &&
        money(input.threshold) !== 0n
      )
        throw new ForbiddenException(
          "Security approval thresholds cannot be lowered",
        );
      branchId = null;
      payload = {
        action: input.policyAction,
        threshold: input.threshold,
        ttlSeconds: input.ttlSeconds,
      };
    }
    return { payload, branchId };
  }
  async request(
    p: IdentityContext,
    input: ApprovalRequestInput,
    requestId: string,
  ) {
    return this.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.live(tx, p);
        const { payload, branchId } = await this.descriptor(tx, p, input);
        const [policy] = await tx.query<{ ttl_seconds: number }>(
          "SELECT ttl_seconds FROM identity.approval_policies WHERE organization_id=$1 AND action=$2",
          [p.organizationId, input.action],
        );
        if (!policy)
          throw new ForbiddenException("Approval policy unavailable");
        const id = randomUUID();
        await tx.query(
          "INSERT INTO identity.approvals(id,organization_id,branch_id,requester_id,requester_session_id,action,target_id,payload_hash,expires_at,payload) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now()+$9*interval '1 second',$10)",
          [
            id,
            p.organizationId,
            branchId,
            p.userId,
            p.sessionId,
            input.action,
            input.targetId,
            approvalDigest(
              input.action,
              input.targetId,
              branchId,
              "0",
              payload,
            ),
            policy.ttl_seconds,
            payload,
          ],
        );
        await this.auth.audit.append(
          tx,
          { ...contextOf(p, requestId), branchId },
          "security.approval.requested",
          "approval",
          id,
          {
            payloadHash: approvalDigest(
              input.action,
              input.targetId,
              branchId,
              "0",
              payload,
            ),
            operation: input.action,
            targetId: input.targetId,
          },
        );
        return { id, action: input.action, targetId: input.targetId, branchId };
      },
    );
  }
  async list(p: IdentityContext) {
    const rows = await this.auth.store.query<
      {
        id: string;
        action: string;
        branchId: string | null;
        requesterId: string;
      } & Record<string, unknown>
    >(
      'SELECT payload,id,action,target_id AS "targetId",branch_id AS "branchId",requester_id AS "requesterId",approver_id AS "approverId",status,created_at AS "createdAt",expires_at AS "expiresAt" FROM identity.approvals WHERE organization_id=$1 AND (requester_id=$2 OR ($3::boolean AND (branch_id=$4 OR $5::boolean))) ORDER BY created_at DESC LIMIT 100',
      [
        p.organizationId,
        p.userId,
        p.permissions.includes("security.approvals.approve"),
        p.branchId,
        p.globalPermissions.includes("security.approvals.approve"),
      ],
    );
    return rows
      .map((row) => ({
        ...row,
        canApprove:
          row.requesterId !== p.userId &&
          canApprove(p, row.action, row.branchId),
      }))
      .filter((row) => row.requesterId === p.userId || row.canApprove);
  }
  async decide(
    p: IdentityContext,
    id: string,
    approve: boolean,
    requestId: string,
  ) {
    return this.auth.store.transaction(
      "org:" + p.organizationId,
      async (tx) => {
        await this.live(tx, p);
        const [row] = await tx.query<Approval>(
          "SELECT * FROM identity.approvals WHERE id=$1 AND organization_id=$2 FOR UPDATE",
          [id, p.organizationId],
        );
        if (!row) throw new NotFoundException();
        if (
          !canApprove(p, row.action, row.branch_id) ||
          row.requester_id === p.userId ||
          row.status !== "pending" ||
          row.expires_at <= new Date()
        )
          throw new ForbiddenException();
        await tx.query(
          "UPDATE identity.approvals SET status=$2,approver_id=$3,approver_session_id=$4 WHERE id=$1",
          [id, approve ? "approved" : "denied", p.userId, p.sessionId],
        );
        await this.auth.audit.append(
          tx,
          {
            ...contextOf(p, requestId),
            branchId: row.branch_id,
            approvalId: id,
          },
          approve ? "security.approval.approved" : "security.approval.denied",
          "approval",
          id,
        );
        return { id, status: approve ? "approved" : "denied" };
      },
    );
  }
  async consume(
    tx: Sql,
    p: IdentityContext,
    action: string,
    targetId: string,
    branchId: string | null,
    payload: unknown,
    approvalId: string | undefined,
    amount = "0",
    force = false,
  ) {
    if (!approvalActions.includes(action))
      throw new ForbiddenException("Unknown approval policy");
    const [policy] = await tx.query<{ threshold: string }>(
      "SELECT threshold::text FROM identity.approval_policies WHERE organization_id=$1 AND action=$2",
      [p.organizationId, action],
    );
    if (!policy) throw new ForbiddenException();
    if (
      !force &&
      !securityActions.includes(action as (typeof securityActions)[number]) &&
      money(amount) < money(policy.threshold)
    )
      return null;
    if (!approvalId)
      throw new ForbiddenException("Supervisor approval required");
    const [row] = await tx.query<Approval>(
      "SELECT * FROM identity.approvals WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [approvalId, p.organizationId],
    );
    if (
      !row ||
      row.requester_id !== p.userId ||
      row.requester_session_id !== p.sessionId ||
      row.approver_id === p.userId ||
      !row.approver_id ||
      row.status !== "approved" ||
      row.expires_at <= new Date() ||
      row.action !== action ||
      row.target_id !== targetId ||
      row.branch_id !== branchId ||
      money(row.amount) !== money(amount) ||
      !equal(
        row.payload_hash,
        approvalDigest(action, targetId, branchId, amount, payload),
      )
    )
      throw new ForbiddenException("Approval is invalid for this operation");
    const [approver] = await tx.query(
      "SELECT s.id FROM identity.user_sessions s JOIN public.\"User\" u ON u.id=s.user_id JOIN identity.trusted_devices d ON d.id=s.device_id WHERE s.id=$1 AND s.user_id=$2 AND s.organization_id=$3 AND s.revoked_at IS NULL AND s.expires_at>now() AND s.last_seen_at>now()-$4*interval '1 second' AND s.mfa_verified=true AND u.active=true AND d.revoked_at IS NULL",
      [
        row.approver_session_id,
        row.approver_id,
        p.organizationId,
        identityConfigIdle(),
      ],
    );
    const grants = await this.auth.grants(
      tx,
      row.approver_id,
      p.organizationId,
    );
    if (
      !approver ||
      !canApprove(
        {
          permissions: effectiveGrants(grants, branchId),
          globalPermissions: effectiveGrants(grants, null),
          branchId,
        },
        action,
        branchId,
      )
    )
      throw new ForbiddenException("Approver authorization was revoked");
    await tx.query(
      "UPDATE identity.approvals SET status='consumed',consumed_at=now() WHERE id=$1",
      [row.id],
    );
    return row.id;
  }
  async live(tx: Sql, p: IdentityContext) {
    const [row] = await tx.query(
      "SELECT s.id FROM identity.user_sessions s JOIN public.\"User\" u ON u.id=s.user_id JOIN identity.trusted_devices d ON d.id=s.device_id WHERE s.id=$1 AND s.organization_id=$2 AND s.user_id=$3 AND s.revoked_at IS NULL AND s.expires_at>now() AND s.last_seen_at>now()-$4*interval '1 second' AND u.active=true AND d.revoked_at IS NULL FOR UPDATE OF s",
      [p.sessionId, p.organizationId, p.userId, identityConfigIdle()],
    );
    if (!row) throw new ForbiddenException();
  }
}
import { identityConfig } from "./config.js";
function identityConfigIdle() {
  return identityConfig().SESSION_IDLE_SECONDS;
}
