import { z } from "@retail/validation";
const statusSchema = z.object({
  printer: z.object({
    available: z.boolean(),
    protocol: z.string(),
    physicalConfirmation: z.boolean(),
  }),
  drawer: z.object({ available: z.boolean() }),
  scale: z.object({ available: z.boolean() }),
  display: z.object({ available: z.boolean() }),
  paymentTerminal: z.object({ available: z.boolean() }),
});
const jobSchema = z.object({
  jobId: z.uuid(),
  status: z.enum(["submitted", "uncertain"]),
  message: z.string(),
});
export type BridgeStatus = z.infer<typeof statusSchema>;
export class LocalHardwareBridge {
  constructor(private readonly token: string) {}
  private async request(path: string, method = "GET", body?: unknown) {
    if (!/^[a-f0-9]{64}$/i.test(this.token))
      throw new Error("A locally provisioned bridge pairing token is required");
    const response = await globalThis.fetch("http://127.0.0.1:4319" + path, {
      method,
      credentials: "omit",
      cache: "no-store",
      headers: {
        authorization: "Bearer " + this.token,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok)
      throw new Error(
        "Local bridge unavailable, unpaired or device not configured",
      );
    return response.json() as Promise<unknown>;
  }
  async status() {
    return statusSchema.parse(await this.request("/status"));
  }
  async print(jobId: string, lines: readonly string[]) {
    return jobSchema.parse(
      await this.request("/receipt", "POST", { jobId, lines }),
    );
  }
  async openDrawer(jobId: string) {
    return jobSchema.parse(await this.request("/drawer", "POST", { jobId }));
  }
}
