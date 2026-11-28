import {
  z,
  procurementCommands,
  procurementPage,
  procurementDetail,
  procurementRow,
  procurementResult,
  procurementQuerySchema,
  type ProcurementCommand,
} from "@retail/validation";
import { IdentityApi } from "./identity.js";
export class ProcurementApi {
  constructor(readonly identity: IdentityApi) {}
  list(
    kind: "suppliers" | "documents" | "agreements" | "payables",
    input: z.input<typeof procurementQuerySchema>,
  ) {
    const q = procurementQuerySchema.parse(input);
    return this.identity.request(
      "procurement/list/" +
        kind +
        "?" +
        new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)])),
      procurementPage,
    );
  }
  document(id: string) {
    return this.identity.request(
      "procurement/documents/" + z.uuid().parse(id),
      procurementDetail,
    );
  }
  supplier(id: string, branchId: string) {
    return this.identity.request(
      "procurement/suppliers/" +
        z.uuid().parse(id) +
        "?branchId=" +
        z.uuid().parse(branchId),
      procurementRow,
    );
  }
  report(type: "performance" | "suggestions", branchId: string) {
    return this.identity.request(
      "procurement/reports/" + type + "?branchId=" + z.uuid().parse(branchId),
      z.array(procurementRow),
    );
  }
  notifications(branchId: string) {
    return this.identity.request(
      "procurement/notifications?branchId=" + z.uuid().parse(branchId),
      z.array(procurementRow),
    );
  }
  file(id: string) {
    return this.identity.request(
      "procurement/files/" + z.uuid().parse(id),
      z.object({
        id: z.uuid(),
        name: z.string(),
        mime: z.enum(["application/pdf", "text/plain"]),
        sha256: z.string(),
        base64: z.string(),
      }),
    );
  }
  command(action: ProcurementCommand, input: unknown, id?: string) {
    const body = procurementCommands[action].parse(input);
    return this.identity.request(
      id
        ? "procurement/documents/" + z.uuid().parse(id) + "/" + action
        : "procurement/commands/" + action,
      procurementResult,
      "POST",
      body,
    );
  }
}
export type ProcurementDocument = z.infer<typeof procurementDetail>;

export { procurementKinds } from "@retail/validation";
export type { ProcurementCommand } from "@retail/validation";
