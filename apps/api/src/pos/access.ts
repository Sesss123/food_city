import {
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { AuthService } from "../identity/auth.service.js";
import { type Sql } from "../identity/store.js";
import {
  canAccessBranch,
  contextOf,
  type IdentityContext,
} from "../identity/types.js";
import { canonical, digest } from "../identity/crypto.js";
import { ConflictException } from "@nestjs/common";
export interface Terminal extends Record<string, unknown> {
  id: string;
  branch_id: string;
  code: string;
  branch_code: string;
  branch_name: string;
  timezone: string;
  currency: string;
  organization_name: string;
}
@Injectable()
export class PosAccess {
  constructor(@Inject(AuthService) readonly auth: AuthService) {}
  async terminal(
    tx: Sql,
    p: IdentityContext,
    id: string,
    permission = "pos.sales.create",
  ) {
    const [terminal] = await tx.query<Terminal>(
      'SELECT t.id,t."branchId" AS branch_id,t.code,b.code AS branch_code,b.name AS branch_name,b.timezone,o.currency,o.name AS organization_name FROM public."Terminal" t JOIN public."Branch" b ON b.id=t."branchId" JOIN public."Organization" o ON o.id=t."organizationId" WHERE t.id=$1 AND t."organizationId"=$2 AND t.active=true AND b.active=true',
      [id, p.organizationId],
    );
    if (!terminal) throw new NotFoundException();
    if (
      !canAccessBranch(p, permission, terminal.branch_id) ||
      (p.terminalId && p.terminalId !== id)
    )
      throw new ForbiddenException();
    if (terminal.currency !== "LKR")
      throw new ForbiddenException("Only LKR settlement is configured");
    return terminal;
  }
  async live(tx: Sql, p: IdentityContext, permission: string) {
    await this.auth.assertLiveSession(tx, p);
    const grants = await this.auth.grants(tx, p.userId, p.organizationId);
    const effective = grants.filter(
      (g) => g.branchId === null || g.branchId === p.branchId,
    );
    if (!effective.some((g) => g.permission === permission))
      throw new ForbiddenException();
  }
  async command<T>(
    p: IdentityContext,
    key: string,
    operation: string,
    body: unknown,
    work: (tx: Sql) => Promise<T>,
  ): Promise<T> {
    return this.auth.store.transaction(
      "pos-command:" + p.organizationId + ":" + p.userId + ":" + key,
      async (tx) => {
        const hash = digest(canonical({ operation, body }));
        const [previous] = await tx.query<{
          request_hash: string;
          response: T;
        }>(
          "SELECT request_hash,response FROM retail.idempotency WHERE organization_id=$1 AND actor_id=$2 AND key=$3",
          [p.organizationId, p.userId, key],
        );
        if (previous) {
          if (previous.request_hash !== hash)
            throw new ConflictException(
              "Idempotency key was used for a different request",
            );
          return previous.response;
        }
        const response = await work(tx);
        await tx.query(
          "INSERT INTO retail.idempotency(organization_id,actor_id,key,operation,request_hash,response) VALUES($1,$2,$3,$4,$5,$6)",
          [p.organizationId, p.userId, key, operation, hash, response],
        );
        return response;
      },
    );
  }
  event(
    tx: Sql,
    p: IdentityContext,
    branchId: string,
    terminalId: string,
    action: string,
    targetId: string,
    requestId: string,
    approvalId?: string | null,
  ) {
    return this.auth.audit.append(
      tx,
      {
        ...contextOf(p, requestId),
        branchId,
        terminalId,
        approvalId: approvalId ?? null,
      },
      action,
      "retail",
      targetId,
    );
  }
  async outbox(
    tx: Sql,
    p: IdentityContext,
    type: string,
    payload: Record<string, unknown>,
  ) {
    await tx.query(
      'INSERT INTO public."OutboxEvent"(id,"organizationId",type,payload) VALUES($1,$2,$3,$4)',
      [randomUUID(), p.organizationId, type, payload],
    );
  }
}
