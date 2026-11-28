import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { AuthService } from "../identity/auth.service.js";
import {
  canAccessBranch,
  contextOf,
  effectiveGrants,
  type IdentityContext,
} from "../identity/types.js";
import type { Sql } from "../identity/store.js";
import { canonical, digest } from "../identity/crypto.js";
@Injectable()
export class InventoryAccess {
  constructor(@Inject(AuthService) readonly auth: AuthService) {}
  scope(p: IdentityContext, branchId: string, permission: string | string[]) {
    const required = Array.isArray(permission) ? permission : [permission];
    if (
      !required.some((code) => canAccessBranch(p, code, branchId)) ||
      (p.terminalId && p.branchId !== branchId)
    )
      throw new ForbiddenException();
  }
  async branch(
    tx: Sql,
    p: IdentityContext,
    branchId: string,
    permission: string | string[],
  ) {
    this.scope(p, branchId, permission);
    const [branch] = await tx.query<{ id: string; timezone: string }>(
      'SELECT id,timezone FROM public."Branch" WHERE id=$1 AND "organizationId"=$2 AND active=true',
      [branchId, p.organizationId],
    );
    if (!branch) throw new NotFoundException();
    return branch;
  }
  async command<T>(
    p: IdentityContext,
    event: string,
    operation: string,
    branches: string[],
    permission: string,
    body: unknown,
    work: (tx: Sql) => Promise<T>,
  ) {
    return this.auth.store.transaction(
      "inventory-event:" + p.organizationId + ":" + event,
      async (tx) => {
        await this.auth.assertLiveSession(tx, p);
        const grants = await this.auth.grants(tx, p.userId, p.organizationId),
          fresh = {
            ...p,
            permissions: effectiveGrants(grants, p.branchId),
            globalPermissions: effectiveGrants(grants, null),
          };
        for (const branchId of branches) {
          await this.branch(tx, p, branchId, permission);
          this.scope(fresh, branchId, permission);
        }
        const hash = digest(canonical({ operation, body }));
        const [old] = await tx.query<{
          actor_id: string;
          request_hash: string;
          response: T;
        }>(
          "SELECT actor_id,request_hash,response FROM inventory.commands WHERE organization_id=$1 AND source_event=$2",
          [p.organizationId, event],
        );
        if (old) {
          if (old.request_hash !== hash || old.actor_id !== p.userId)
            throw new ConflictException(
              "Source event already belongs to another operation or actor",
            );
          return old.response;
        }
        const response = await work(tx);
        await tx.query(
          "INSERT INTO inventory.commands(organization_id,source_event,actor_id,operation,request_hash,response) VALUES($1,$2,$3,$4,$5,$6)",
          [p.organizationId, event, p.userId, operation, hash, response],
        );
        return response;
      },
    );
  }
  async audit(
    tx: Sql,
    p: IdentityContext,
    branchId: string,
    action: string,
    id: string,
    requestId: string,
    approvalId: string | null = null,
    metadata: Record<string, unknown> = {},
  ) {
    await this.auth.audit.append(
      tx,
      {
        ...contextOf(p, requestId),
        branchId,
        terminalId: p.branchId === branchId ? p.terminalId : null,
        approvalId,
      },
      action,
      "inventory",
      id,
      metadata,
    );
    await tx.query(
      'INSERT INTO public."OutboxEvent"(id,"organizationId",type,payload) VALUES($1,$2,$3,$4)',
      [randomUUID(), p.organizationId, action, { id, branchId }],
    );
  }
}
