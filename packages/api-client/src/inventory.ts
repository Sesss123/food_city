import { IdentityApi } from "./identity.js";
import {
  z,
  inventoryCommandSchemas,
  inventoryBranchesSchema,
  inventoryProductsSchema,
  inventoryBinsSchema,
  stockPageSchema,
  movementPageSchema,
  inventoryRowsSchema,
  inventoryDocumentSchema,
  inventoryDashboardSchema,
  type InventoryCommand,
  type stockRowSchema,
} from "@retail/validation";
export type InventoryStockRow = z.infer<typeof stockRowSchema>;
export type InventoryDocument = z.infer<typeof inventoryDocumentSchema>;
export type InventoryReport =
  "valuation" | "variance" | "shrinkage" | "tieout" | "low-stock" | "expiry";
export type InventoryAction = InventoryCommand;
const mutation = z
  .object({ id: z.uuid(), state: z.string().optional() })
  .passthrough();
const paths: Record<InventoryCommand, string> = {
  bins: "bins",
  sites: "sites",
  units: "units",
  grns: "grns",
  "grn-approve": "grns/:id/approve",
  "grn-receive": "grns/:id/receive",
  transfers: "transfers",
  "transfer-approve": "transfers/:id/approve",
  "transfer-cancel": "transfers/:id/cancel",
  "transfer-pick": "transfers/:id/pick",
  "transfer-dispatch": "transfers/:id/dispatch",
  "transfer-receive": "transfers/:id/receive",
  "transfer-loss": "transfers/:id/loss",
  damage: "damage",
  expiry: "expiry",
  counts: "counts",
  "count-capture": "counts/:id/capture",
  "count-submit": "counts/:id/submit",
  "count-cancel": "counts/:id/cancel",
  "count-approval": "counts/:id/approval",
  "count-post": "counts/:id/post",
  adjustments: "adjustments",
  found: "found",
  "adjustment-approval": "adjustments/:id/approval",
  "adjustment-post": "adjustments/:id/post",
  reorder: "reorder",
  replenishments: "replenishments",
};
export class InventoryApi {
  constructor(private readonly api: IdentityApi) {}
  private query(values: Record<string, string | number | undefined>) {
    return new URLSearchParams(
      Object.entries(values)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, String(v)]),
    ).toString();
  }
  branches(directory = false) {
    return this.api.request(
      "inventory/" + (directory ? "directory" : "branches"),
      inventoryBranchesSchema,
    );
  }
  bins(branchId: string) {
    return this.api.request(
      "inventory/bins?" + this.query({ branchId }),
      inventoryBinsSchema,
    );
  }
  products(branchId: string, q = "") {
    return this.api.request(
      "inventory/products?" + this.query({ branchId, q, limit: 100 }),
      inventoryProductsSchema,
    );
  }
  stock(branchId: string, q = "", cursor?: string, productId?: string) {
    return this.api.request(
      "inventory/stock?" +
        this.query({ branchId, q, cursor, productId, limit: 50 }),
      stockPageSchema,
    );
  }
  movements(branchId: string, productId?: string, cursor?: string) {
    return this.api.request(
      "inventory/movements?" +
        this.query({ branchId, productId, cursor, limit: 50 }),
      movementPageSchema,
    );
  }
  dashboard(branchId: string) {
    return this.api.request(
      "inventory/dashboard?" + this.query({ branchId }),
      inventoryDashboardSchema,
    );
  }
  documents(
    kind: "grns" | "transfers" | "counts" | "adjustments" | "replenishments",
    branchId: string,
  ) {
    return this.api.request(
      "inventory/" + kind + "?" + this.query({ branchId }),
      inventoryRowsSchema,
    );
  }
  document(kind: "grns" | "transfers" | "counts" | "adjustments", id: string) {
    return this.api.request(
      "inventory/" + kind + "/" + z.uuid().parse(id),
      inventoryDocumentSchema,
    );
  }
  report(branchId: string, type: InventoryReport, days = 30) {
    return this.api.request(
      "inventory/reports?" + this.query({ branchId, type, days }),
      inventoryRowsSchema,
    );
  }
  command(action: InventoryCommand, input: unknown, id?: string) {
    const body = inventoryCommandSchemas[action].parse(input),
      path = paths[action];
    return this.api.request(
      "inventory/" +
        (path.includes(":id") ? path.replace(":id", z.uuid().parse(id)) : path),
      mutation,
      "POST",
      body,
    );
  }
}
