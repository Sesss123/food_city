import type { Request } from "express";
import type { Principal } from "@retail/shared-types";
export interface IdentityContext extends Principal {
  sessionId: string;
  deviceId: string;
  branchId: string | null;
  terminalId: string | null;
  globalPermissions: readonly string[];
  mfaVerified: boolean;
  mfaRequired: boolean;
  stepUpAt: string | null;
  expiresAt: string;
  displayName: string;
}
export type IdentityRequest = Request & {
  principal?: IdentityContext;
  correlationId?: string;
};
export interface AuditContext {
  organizationId: string | null;
  actorId: string | null;
  branchId: string | null;
  terminalId: string | null;
  requestId: string;
  approvalId?: string | null;
}
export const contextOf = (
  principal: IdentityContext,
  requestId: string,
): AuditContext => ({
  organizationId: principal.organizationId,
  actorId: principal.userId,
  branchId: principal.branchId,
  terminalId: principal.terminalId,
  requestId,
});
export interface Grant {
  permission: string;
  branchId: string | null;
}
export function effectiveGrants(grants: Grant[], branchId: string | null) {
  return [
    ...new Set(
      grants
        .filter(
          (g) =>
            g.branchId === null ||
            (branchId !== null && g.branchId === branchId),
        )
        .map((g) => g.permission),
    ),
  ];
}
export function canAccessBranch(
  context: Pick<
    IdentityContext,
    "permissions" | "globalPermissions" | "branchId"
  >,
  permission: string,
  branchId: string | null,
) {
  return (
    context.globalPermissions.includes(permission) ||
    (branchId !== null &&
      context.branchId === branchId &&
      context.permissions.includes(permission))
  );
}
