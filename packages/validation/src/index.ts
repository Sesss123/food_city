import { z } from "zod";
export * from "./identity.js";
export * from "./pos.js";
export * from "./inventory.js";
export * from "./inventory.js";
export { z } from "zod";
export type { ZodType } from "zod";
export const healthSchema = z.object({
  status: z.enum(["ok", "unavailable"]),
  dependencies: z.object({ postgres: z.boolean(), redis: z.boolean() }),
});
export const environmentSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).max(253).default("0.0.0.0"),
  TRUST_PROXY: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  DATABASE_URL: z
    .url()
    .refine((v) => v.startsWith("postgresql://"), "PostgreSQL URL required"),
  REDIS_URL: z.url().refine((v) => /^rediss?:/.test(v), "Redis URL required"),
  CORS_ORIGINS: z
    .string()
    .default(
      "http://localhost:5173,http://localhost:5174,http://localhost:5175",
    )
    .transform((v) => v.split(",").map((s) => s.trim()))
    .refine(
      (v) =>
        v.every((s) => {
          try {
            const u = new URL(s);
            return ["http:", "https:"].includes(u.protocol) && u.origin === s;
          } catch {
            return false;
          }
        }),
      "Explicit origins required",
    ),
  ENABLE_PAYMENTS: z.enum(["false"]).default("false"),
  ENABLE_HARDWARE: z.enum(["false"]).default("false"),
  PAYMENT_WEBHOOK_SECRET: z.string().min(32).max(256).optional(),
  PAYMENT_WEBHOOK_MAX_AGE_SECONDS: z.coerce.number().int().min(30).max(900).default(300),
  OFFLINE_SIGNING_PRIVATE_KEY: z.string().min(64).optional(),
  OFFLINE_SIGNING_PUBLIC_KEY: z.string().min(32).optional(),
  OFFLINE_SIGNING_KEY_ID: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).default("default"),
  OFFLINE_MAX_DURATION_SECONDS: z.coerce.number().int().min(60).max(86400).default(900),
  BRANCH_SYNC_MTLS_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  BRANCH_SYNC_MTLS_KEY: z.string().min(64).optional(),
  BRANCH_SYNC_MTLS_CERT: z.string().min(64).optional(),
  BRANCH_SYNC_CLIENT_CA: z.string().min(64).optional(),
}).superRefine((env, ctx) => {
  const configured = [env.BRANCH_SYNC_MTLS_PORT, env.BRANCH_SYNC_MTLS_KEY, env.BRANCH_SYNC_MTLS_CERT, env.BRANCH_SYNC_CLIENT_CA].filter((value) => value !== undefined).length;
  if (configured !== 0 && configured !== 4) {
    ctx.addIssue({ code: "custom", path: ["BRANCH_SYNC_MTLS_CERT"], message: "Configure the complete branch sync mTLS listener (port, key, certificate and client CA) together" });
  }
});
export type Environment = z.infer<typeof environmentSchema>;

export * from "./procurement.js";

export * from "./finance.js";
