import { z } from "zod";
const uuid = z.uuid();
export const password = z
  .string()
  .min(15)
  .max(128)
  .refine((s) => BufferSafeLength(s) <= 512, "Password too long");
function BufferSafeLength(s: string) {
  return new TextEncoder().encode(s).length;
}
export const loginSchema = z
  .object({
    // Organization codes are stored in canonical uppercase form. Normalize
    // browser input here so case differences do not cause valid logins to
    // fail the exact organization lookup in the authentication service.
    organization: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .transform((value) => value.toUpperCase()),
    email: z
      .email()
      .max(254)
      .transform((s) => s.toLowerCase()),
    password: z.string().min(1).max(128),
    branchId: uuid.nullable().default(null),
    deviceName: z.string().trim().min(1).max(100).default("Browser"),
  })
  .strict();
export const factorSchema = z
  .object({ code: z.string().regex(/^(\d{6}|[A-Za-z0-9_-]{22})$/) })
  .strict();
export const stepUpSchema = z
  .object({
    password: z.string().min(1).max(128),
    code: z
      .string()
      .regex(/^(\d{6}|[A-Za-z0-9_-]{22})$/)
      .optional(),
  })
  .strict();
export const forgotSchema = z
  .object({
    organization: z.string().min(1).max(32),
    email: z
      .email()
      .max(254)
      .transform((s) => s.toLowerCase()),
  })
  .strict();
export const resetSchema = z
  .object({
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    password,
    code: z
      .string()
      .regex(/^(\d{6}|[A-Za-z0-9_-]{22})$/)
      .optional(),
  })
  .strict();
export const userSchema = z
  .object({
    email: z
      .email()
      .max(254)
      .transform((s) => s.toLowerCase()),
    displayName: z.string().trim().min(1).max(200),
    password,
  })
  .strict();
export const userProfileUpdateSchema = z.object({
  email: z.email().max(254).transform((s) => s.toLowerCase()),
  displayName: z.string().trim().min(1).max(200),
}).strict();
export const roleSchema = z
  .object({
    code: z.string().regex(/^[a-z][a-z0-9_.-]{1,63}$/),
    name: z.string().trim().min(1).max(100),
    permissions: z.array(z.string().max(128)).min(1).max(100),
  })
  .strict();
export const assignmentSchema = z
  .object({
    roleId: uuid,
    branchId: uuid.nullable(),
    expiresAt: z.iso.datetime({ offset: true }).nullable().default(null),
    approvalId: uuid,
  })
  .strict();
export const approvalRequestSchema = z
  .object({
    action: z.enum([
      "staff.disable",
      "security.device.revoke",
      "security.role.assign",
      "security.role.revoke",
      "security.policy.update",
    ]),
    targetId: uuid,
    branchId: uuid.nullable().default(null),
    roleId: uuid.optional(),
    expiresAt: z.iso.datetime({ offset: true }).nullable().default(null),
    policyAction: z.string().max(100).optional(),
    threshold: z
      .string()
      .regex(/^(0|[1-9]\d{0,14})(\.\d{1,4})?$/)
      .optional(),
    ttlSeconds: z.number().int().min(30).max(600).optional(),
  })
  .strict();
export const approvalDecisionSchema = z
  .object({ approve: z.boolean() })
  .strict();
export const approvalUseSchema = z.object({ approvalId: uuid }).strict();
export const deviceSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    branchId: uuid,
    terminalId: uuid,
  })
  .strict();
export const pairSchema = z
  .object({ credential: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
  .strict();
export const pageSchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    offset: z.coerce.number().int().min(0).max(100000).default(0),
  })
  .strict();
export const branchSchema = z.object({
  code: z.string().trim().regex(/^[A-Z0-9][A-Z0-9_-]{1,31}$/),
  name: z.string().trim().min(1).max(200),
  timezone: z.string().trim().min(1).max(64).default("Asia/Colombo"),
  address: z.string().trim().max(500).default(""),
  active: z.boolean().default(true),
}).strict();
export const branchUpdateSchema = branchSchema.extend({ id: uuid }).strict();
export const policySchema = z
  .object({
    action: z.string().max(100),
    threshold: z.string().regex(/^(0|[1-9]\d{0,14})(\.\d{1,4})?$/),
    ttlSeconds: z.number().int().min(30).max(600),
    approvalId: uuid,
  })
  .strict();
export type LoginInput = z.infer<typeof loginSchema>;
export type StepUpInput = z.infer<typeof stepUpSchema>;
export type ResetInput = z.infer<typeof resetSchema>;
export type ApprovalRequestInput = z.infer<typeof approvalRequestSchema>;
export const identityViewSchema = z.object({
  userId: uuid,
  organizationId: uuid,
  sessionId: uuid,
  deviceId: uuid,
  branchId: uuid.nullable(),
  terminalId: uuid.nullable(),
  permissions: z.array(z.string()),
  globalPermissions: z.array(z.string()),
  mfaVerified: z.boolean(),
  mfaRequired: z.boolean(),
  stepUpAt: z.string().nullable(),
  expiresAt: z.string(),
  displayName: z.string(),
});
export const csrfResponseSchema = z.object({ csrfToken: z.string() });
export const loginResponseSchema = z.object({
  authenticated: z.boolean().optional(),
  mfaRequired: z.boolean().optional(),
  branchSelectionRequired: z.boolean().optional(),
  branches: z.array(z.object({ id: uuid, name: z.string() })).optional(),
});
export const resultSchema = z.record(z.string(), z.unknown());
export const mfaEnrollmentResponseSchema = z.object({
  secret: z.string().regex(/^[A-Z2-7]+$/),
  uri: z.string().startsWith("otpauth://totp/"),
  expiresAt: z.iso.datetime(),
});
export const recoveryCodesResponseSchema = z.object({
  recoveryCodes: z.array(z.string().regex(/^[A-Za-z0-9_-]{22}$/)).length(10),
});
export const userListSchema = z.array(
  z.object({
    id: uuid,
    email: z.string(),
    displayName: z.string(),
    active: z.boolean(),
    assignments: z.array(
      z.object({
        id: uuid,
        roleId: uuid,
        role: z.string(),
        branchId: uuid.nullable(),
        expiresAt: z.string().nullable(),
      }),
    ),
  }),
);
export const roleListSchema = z.array(
  z.object({
    id: uuid,
    code: z.string(),
    name: z.string(),
    systemRole: z.boolean(),
    permissions: z.array(z.string()),
  }),
);
export const sessionListSchema = z.array(
  z.object({
    id: uuid,
    createdAt: z.string(),
    lastSeenAt: z.string(),
    expiresAt: z.string(),
    revokedAt: z.string().nullable(),
    deviceName: z.string(),
    branchId: uuid.nullable(),
  }),
);
export const deviceListSchema = z.array(
  z.object({
    id: uuid,
    ownerId: uuid,
    branchId: uuid.nullable(),
    terminalId: uuid.nullable(),
    name: z.string(),
    kind: z.string(),
    revokedAt: z.string().nullable(),
  }),
);
export const approvalListSchema = z.array(
  z.object({
    payload: z.record(z.string(), z.unknown()),
    canApprove: z.boolean(),
    id: uuid,
    action: z.string(),
    targetId: uuid,
    branchId: uuid.nullable(),
    requesterId: uuid,
    approverId: uuid.nullable(),
    status: z.string(),
    expiresAt: z.string(),
  }),
);
export type IdentityView = z.infer<typeof identityViewSchema>;
