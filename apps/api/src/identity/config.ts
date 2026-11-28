import { z } from "@retail/validation";
import { resolveSecretFiles } from "../config.js";
const secret = z.string().regex(/^[a-f0-9]{64}$/i);
const keyId = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/);
const keyring = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}, z.record(z.string(), secret).optional());
const schema = z
  .object({
    MFA_ENABLED: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
    ENABLE_PASSWORD_RESET_EMAIL: z.enum(["true", "false"]).default("false"),
    IDENTITY_QUEUE_PREFIX: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .default("retail-identity"),
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    IDENTITY_CSRF_KEY: secret,
    IDENTITY_CSRF_ACTIVE_KEY_ID: keyId.default("legacy"),
    IDENTITY_CSRF_KEYRING: keyring,
    IDENTITY_MFA_KEY: secret,
    IDENTITY_MFA_ACTIVE_KEY_ID: keyId.default("legacy"),
    IDENTITY_MFA_KEYRING: keyring,
    IDENTITY_AUDIT_KEY: secret,
    IDENTITY_AUDIT_ACTIVE_KEY_ID: keyId.default("legacy"),
    IDENTITY_AUDIT_KEYRING: keyring,
    ARGON_MEMORY_KIB: z.coerce
      .number()
      .int()
      .min(19456)
      .max(262144)
      .default(65536),
    ARGON_ITERATIONS: z.coerce.number().int().min(2).max(10).default(3),
    ARGON_PARALLELISM: z.coerce.number().int().min(1).max(4).default(1),
    SESSION_SECONDS: z.coerce.number().int().min(300).max(86400).default(28800),
    SESSION_IDLE_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .max(3600)
      .default(900),
    ACCESS_SECONDS: z.coerce.number().int().min(60).max(900).default(600),
    STEP_UP_SECONDS: z.coerce.number().int().min(30).max(600).default(300),
    MFA_ENROLLMENT_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .max(900)
      .default(600),
    LOGIN_MAX_FAILURES: z.coerce.number().int().min(3).max(10).default(5),
    LOGIN_LOCK_SECONDS: z.coerce.number().int().min(60).max(1800).default(900),
    PUBLIC_APP_URL: z.url().default("http://localhost:5174"),
    SMTP_HOST: z.string().max(253).optional(),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
    SMTP_USER: z.string().optional(),
    SMTP_PASSWORD: z.string().optional(),
    SMTP_SECURE: z.enum(["true", "false"]).default("true"),
    MAIL_FROM: z.email().optional(),
  })
  .superRefine((value, ctx) => {
    for (const family of ["CSRF", "MFA", "AUDIT"] as const) {
      const activeId = value[`IDENTITY_${family}_ACTIVE_KEY_ID`];
      const keys = value[`IDENTITY_${family}_KEYRING`];
      if (activeId !== "legacy" && !keys?.[activeId])
        ctx.addIssue({ code: "custom", path: [`IDENTITY_${family}_KEYRING`], message: "Active key ID must resolve to a configured retained key" });
    }
    const url = new URL(value.PUBLIC_APP_URL);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      ctx.addIssue({
        code: "custom",
        path: ["PUBLIC_APP_URL"],
        message: "A trusted application URL without credentials is required",
      });
    if (value.NODE_ENV === "production" && url.protocol !== "https:")
      ctx.addIssue({
        code: "custom",
        path: ["PUBLIC_APP_URL"],
        message: "HTTPS required",
      });
    if (value.SESSION_IDLE_SECONDS > value.SESSION_SECONDS)
      ctx.addIssue({
        code: "custom",
        path: ["SESSION_IDLE_SECONDS"],
        message: "Idle lifetime exceeds absolute lifetime",
      });
  });
export type IdentityConfig = z.infer<typeof schema>;
export const identityConfig = () => {
  const result = schema.safeParse(resolveSecretFiles({ ...process.env }));
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join(".") || "environment"))];
    throw new Error(`Invalid identity configuration: ${fields.join(", ")}`);
  }
  return result.data;
};
