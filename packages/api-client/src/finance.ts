import {
  z,
  financeCommands,
  financeQuery,
  financePage,
  financeRow,
  financeRows,
  type FinanceCommand,
} from "@retail/validation";
import { IdentityApi } from "./identity.js";
export { accountRoles } from "@retail/validation";
export type { FinanceCommand } from "@retail/validation";
export class FinanceApi {
  branches() {
    return this.identity.request(
      "finance/branches",
      z.array(z.object({ id: z.uuid(), code: z.string(), name: z.string() })),
    );
  }
  products(branchId: string, q = "") {
    return this.identity.request(
      "finance/products?" + this.query({ branchId, q, limit: 100 }),
      z.array(
        z.object({
          id: z.uuid(),
          sku: z.string(),
          name: z.string(),
          unit: z.enum(["each", "kg"]),
        }),
      ),
    );
  }
  constructor(readonly identity: IdentityApi) {}
  query(input: z.input<typeof financeQuery>) {
    return new URLSearchParams(
      Object.entries(financeQuery.parse(input))
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, String(v)]),
    ).toString();
  }
  list(kind: string, input: z.input<typeof financeQuery>) {
    return this.identity.request(
      "finance/list/" + encodeURIComponent(kind) + "?" + this.query(input),
      financePage,
    );
  }
  journal(id: string) {
    return this.identity.request(
      "finance/journals/" + z.uuid().parse(id),
      financeRow,
    );
  }
  report(type: string, input: z.input<typeof financeQuery>) {
    return this.identity.request(
      "finance/reports/" + encodeURIComponent(type) + "?" + this.query(input),
      financeRows,
    );
  }
  customer(input: z.input<typeof financeQuery>) {
    return this.identity.request(
      "finance/customer?" + this.query(input),
      financeRow,
    );
  }
  command(action: FinanceCommand, body: unknown, id?: string) {
    return this.identity.request(
      id
        ? "finance/documents/" + z.uuid().parse(id) + "/" + action
        : "finance/commands/" + action,
      z.object({ id: z.uuid(), state: z.string().optional() }).passthrough(),
      "POST",
      financeCommands[action].parse(body),
    );
  }
}
