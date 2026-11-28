import { ForbiddenException } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import type { Audit } from "../identity/audit.js";
import type { IdentityStore, Sql } from "../identity/store.js";
import type { IdentityContext } from "../identity/types.js";
import { OfflineConflictService } from "./offline-conflicts.js";

describe("offline conflict authorization", () => {
  it("rejects a cashier resolving their own conflict even when their grants include supervisor actions", async () => {
    const saleId = "a4913187-3d43-41c7-b099-39f4ac3aab07";
    const row = {
      sale_id: saleId, organization_id: "org", branch_id: "branch", terminal_id: "terminal",
      cashier_id: "cashier", shift_id: "shift", sale_created_at: new Date(), payload_text: "{}",
      payload_hash: "0".repeat(64), error_code: "INVENTORY_STOCK_UNAVAILABLE", last_error: "stock conflict",
      retry_attempts: 1, status: "OPEN", resolved_by: null, resolution_reason: null, resolved_at: null,
    };
    const tx = { query: async <T>() => [row as T] } as unknown as Sql;
    const store = { transaction: async (_key: string, work: (sql: Sql) => unknown) => work(tx) } as unknown as IdentityStore;
    const service = new OfflineConflictService(store, {} as Audit);
    const actor = {
      userId: "cashier", organizationId: "org", permissions: ["pos.sales.read", "pos.voids.create"],
      globalPermissions: [], branchId: "branch", terminalId: "terminal", sessionId: "session", deviceId: "device",
      mfaVerified: true, mfaRequired: true, stepUpAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), displayName: "Cashier",
    } satisfies IdentityContext;

    await expect(service.decide(actor, saleId, { action: "VOID", reason: "Cashier self-approval attempt" }, "self-approval-test"))
      .rejects.toBeInstanceOf(ForbiddenException);
  });
});
