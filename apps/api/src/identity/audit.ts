import { Inject, Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { Prisma } from "../generated/prisma/client.js";
import type { Principal } from "@retail/shared-types";
import { IdentityStore, type Sql } from "./store.js";
import { identityConfig } from "./config.js";
import { auditKeyring } from "./keyrings.js";
import { canonical, equal, mac } from "./crypto.js";
import type { AuditContext } from "./types.js";
const zero = "0".repeat(64);
const allowed = new Set([
  "reason","payloadHash","operation","targetId",
  "roleId",
  "assignmentId",
  "deviceId",
  "sessionId",
  "policyAction",
  "threshold",
  "count",
  "grantScope",
  "mfaMethod","keyId","previousKeyId",
]);
export function sanitizeMetadata(metadata: Record<string, unknown>) {
  const safe: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!allowed.has(key)) continue;
    if (
      value === null ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    )
      safe[key] = value;
    else if (typeof value === "string") safe[key] = value.slice(0, 256);
  }
  return safe;
}
export interface ChainRow extends Record<string, unknown> {
  id: string;
  scope: string;
  sequence: string;
  organization_id: string | null;
  actor_id: string | null;
  branch_id: string | null;
  terminal_id: string | null;
  action: string;
  target_type: string;
  target_id: string;
  occurred_at: Date;
  request_id: string;
  approval_id: string | null;
  metadata: Record<string, unknown>;
  previous_hash: string;
  hash: string;
  key_id?: string | null;
}
export function auditPayload(row: ChainRow) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    actorId: row.actor_id,
    branchId: row.branch_id,
    terminalId: row.terminal_id,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    occurredAt: row.occurred_at.toISOString(),
    requestId: row.request_id,
    approvalId: row.approval_id,
    metadata: row.metadata,
  };
}
export const chainHash = (
  key: string,
  sequence: string,
  previousHash: string,
  payload: unknown,
) => mac(key, canonical({ sequence, previousHash, payload }));

export const chainHashVersioned = (key: string, keyId: string, sequence: string, previousHash: string, payload: unknown) =>
  mac(key, canonical({ keyId, sequence, previousHash, payload }));
@Injectable()
export class Audit {
  constructor(@Inject(IdentityStore) private readonly store: IdentityStore) {}
  async transition(context: AuditContext, previousKeyId: string, reason: string) {
    const scope = context.organizationId ? "org:" + context.organizationId : "system";
    return this.store.transaction(scope, (tx) => this.recordKeyTransition(tx, context, previousKeyId, reason));
  }
  async append(
    tx: Sql,
    context: AuditContext,
    action: string,
    targetType: string,
    targetId: string,
    metadata: Record<string, unknown> = {},
  ) {
    const scope = context.organizationId
      ? "org:" + context.organizationId
      : "system";
    await tx.query(
      "INSERT INTO identity.audit_chain_heads(scope,sequence,hash) VALUES ($1,0,$2) ON CONFLICT DO NOTHING",
      [scope, zero],
    );
    const [head] = await tx.query<{ sequence: string; hash: string }>(
      "SELECT sequence::text,hash FROM identity.audit_chain_heads WHERE scope=$1 FOR UPDATE",
      [scope],
    );
    if (!head) throw new Error("Audit chain unavailable");
    const sequence = (BigInt(head.sequence) + 1n).toString();
    const id = randomUUID();
    const occurredAt = new Date();
    const safe = sanitizeMetadata(metadata);
    const payload = {
      id,
      organizationId: context.organizationId,
      actorId: context.actorId,
      branchId: context.branchId,
      terminalId: context.terminalId,
      action,
      targetType,
      targetId,
      occurredAt: occurredAt.toISOString(),
      requestId: context.requestId,
      approvalId: context.approvalId ?? null,
      metadata: safe,
    };
    const ring = auditKeyring(identityConfig());
    const hash = ring.activeKeyId === "legacy"
      ? chainHash(ring.keys.legacy!, sequence, head.hash, payload)
      : chainHashVersioned(ring.keys[ring.activeKeyId]!, ring.activeKeyId, sequence, head.hash, payload);
    await tx.query(
      "INSERT INTO identity.audit_records(id,scope,sequence,organization_id,actor_id,branch_id,terminal_id,action,target_type,target_id,occurred_at,request_id,approval_id,metadata,previous_hash,hash,key_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)",
      [
        id,
        scope,
        sequence,
        context.organizationId,
        context.actorId,
        context.branchId,
        context.terminalId,
        action,
        targetType,
        targetId,
        occurredAt,
        context.requestId,
        context.approvalId ?? null,
        safe,
        head.hash,
        hash,
        ring.activeKeyId === "legacy" ? null : ring.activeKeyId,
      ],
    );
    await tx.query(
      "UPDATE identity.audit_chain_heads SET sequence=$2,hash=$3 WHERE scope=$1",
      [scope, sequence, hash],
    );
    await tx.query(
      "INSERT INTO identity.security_events(id,organization_id,event_type,occurred_at) VALUES ($1,$2,$3,$4)",
      [id, context.organizationId, action, occurredAt],
    );
    return { id, sequence, hash };
  }
  async recordKeyTransition(tx: Sql, context: AuditContext, previousKeyId: string, reason: string) {
    const ring = auditKeyring(identityConfig());
    const activeKeyId = ring.activeKeyId;
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(previousKeyId) || !ring.keys[previousKeyId] || previousKeyId === activeKeyId || reason.trim().length < 8)
      throw new Error("A distinct prior key ID and documented rotation reason are required");
    return this.append(tx, context, "security.audit.key.rotation", "audit-signing-key", activeKeyId, { previousKeyId, keyId: activeKeyId, reason: reason.trim() });
  }
  // Compatibility adapter for pre-existing application services using Prisma transactions.
  async record(
    tx: Prisma.TransactionClient,
    principal: Principal,
    action: string,
    entityId: string,
    correlationId: string,
  ):Promise<void> {
    const sql: Sql = {
      query: async <T extends Record<string, unknown>>(
        text: string,
        values: unknown[] = [],
      ) => tx.$queryRawUnsafe<T[]>(text, ...values),
    };
    await this.append(
      sql,
      {
        organizationId: principal.organizationId,
        actorId: principal.userId,
        branchId: null,
        terminalId: null,
        requestId: correlationId,
      },
      action,
      "entity",
      entityId,
    );
  }
  async verify(organizationId: string) {
    return this.store.transaction("org:" + organizationId, async (tx) => {
      const scope = "org:" + organizationId;
      let previous = zero;
      let sequence = 0n;
      let cursor = "0";
      for (;;) {
        const rows = await tx.query<ChainRow>(
          "SELECT r.*,r.sequence::text AS sequence FROM identity.audit_records r WHERE r.scope=$1 AND r.sequence>$2 ORDER BY r.sequence LIMIT 1000",
          [scope, cursor],
        );
        if (!rows.length) break;
        for (const row of rows) {
          sequence++;
          const ring = auditKeyring(identityConfig());
          const keyId = row.key_id ?? "legacy";
          const verificationKey = ring.keys[keyId];
          if (
            !verificationKey ||
            row.sequence !== sequence.toString() ||
            !equal(row.previous_hash, previous) ||
            !equal(
              row.hash,
              row.key_id ? chainHashVersioned(verificationKey, keyId, row.sequence, previous, auditPayload(row)) : chainHash(verificationKey, row.sequence, previous, auditPayload(row)),
            )
          )
            return { valid: false, sequence: sequence.toString() };
          previous = row.hash;
        }
        cursor = sequence.toString();
      }
      const [head] = await tx.query<{ sequence: string; hash: string }>(
        "SELECT sequence::text,hash FROM identity.audit_chain_heads WHERE scope=$1",
        [scope],
      );
      const valid = head
        ? head.sequence === sequence.toString() && equal(head.hash, previous)
        : sequence === 0n;
      const checkpoint = {
        scope,
        sequence: sequence.toString(),
        hash: previous,
      };
      const ring = auditKeyring(identityConfig());
      return {
        valid,
        ...checkpoint,
        keyId: ring.activeKeyId,
        signature: mac(
          ring.keys[ring.activeKeyId]!,
          "checkpoint:" + canonical(checkpoint),
        ),
      };
    });
  }
}
