import { healthSchema } from "@retail/validation";
export * from "./identity.js";
export * from "./pos.js";
export * from "./hardware.js";
export * from "./inventory.js";
export {
  approvalListSchema,
  deviceListSchema,
  resultSchema,
  roleListSchema,
  sessionListSchema,
  userListSchema,
} from "@retail/validation";
export type { IdentityView } from "@retail/validation";
import type { Health } from "@retail/shared-types";
export class RetailApi {
  constructor(
    private readonly baseUrl: string,
    private readonly transport: typeof fetch = fetch,
  ) {}
  async readiness(signal?: AbortSignal): Promise<Health> {
    const response = await this.transport(
      this.baseUrl + "/api/v1/health/ready",
      { ...(signal ? { signal } : {}) },
    );
    const body: unknown = await response.json();
    if (!response.ok && response.status !== 503)
      throw new Error("Service request failed (" + response.status + ")");
    return healthSchema.parse(body);
  }
}

export * from "./procurement.js";

export * from "./finance.js";
