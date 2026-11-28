import {
  csrfResponseSchema,
  identityViewSchema,
  loginResponseSchema,
  mfaEnrollmentResponseSchema,
  recoveryCodesResponseSchema,
  posErrorMessages,
  inventoryErrorMessages,
  resultSchema,
} from "@retail/validation";
import { z } from "@retail/validation";
const publicErrors={...posErrorMessages,...inventoryErrorMessages};
export class IdentityHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(
      code && Object.hasOwn(publicErrors, code)
        ? publicErrors[code as keyof typeof publicErrors]
        : status === 403
          ? "Access denied. Check your branch, permissions, MFA enrollment or recent step-up."
          : status === 429
            ? "Too many attempts. Please wait before retrying."
            : status === 401
              ? "Authentication failed or the session expired."
              : status === 503
                ? "The security service or email delivery is unavailable."
                : "The request could not be completed.",
    );
  }
}
export class IdentityApi {
  private refreshing: Promise<void> | undefined;
  constructor(
    private readonly baseUrl: string,
    private readonly transport: typeof fetch = (input, init) =>
      globalThis.fetch(input, init),
  ) {}
  async request<T>(
    path: string,
    schema: { parse: (value: unknown) => T },
    method = "GET",
    body?: unknown,
    retry = true,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (method !== "GET") {
      const response = await this.transport(
        this.baseUrl + "/api/v1/auth/csrf",
        { credentials: "include", cache: "no-store" },
      );
      if (!response.ok) throw new IdentityHttpError(response.status);
      headers["x-csrf-token"] = csrfResponseSchema.parse(
        await response.json(),
      ).csrfToken;
      headers["content-type"] = "application/json";
    }
    const response = await this.transport(this.baseUrl + "/api/v1/" + path, {
      method,
      headers,
      credentials: "include",
      cache: "no-store",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (
      response.status === 401 &&
      retry &&
      ![
        "auth/login",
        "auth/mfa/challenge",
        "auth/refresh",
        "auth/forgot-password",
        "auth/reset-password",
        "auth/pair-device",
      ].includes(path)
    ) {
      this.refreshing ??= this.request(
        "auth/refresh",
        resultSchema,
        "POST",
        {},
        false,
      )
        .then(() => undefined)
        .finally(() => {
          this.refreshing = undefined;
        });
      await this.refreshing;
      return this.request(path, schema, method, body, false);
    }
    if (!response.ok) {
      const errorBody: unknown = await response.json().catch(() => null);
      const code =
        errorBody &&
        typeof errorBody === "object" &&
        "code" in errorBody &&
        typeof errorBody.code === "string"
          ? errorBody.code
          : undefined;
      throw new IdentityHttpError(response.status, code);
    }
    const raw = await response.text();
    // Some successful command endpoints intentionally return 204/no body.
    // Treat that as an empty result instead of surfacing JSON.parse errors.
    return schema.parse(raw.trim() ? JSON.parse(raw) : {});
  }
  me() {
    return this.request("auth/me", identityViewSchema);
  }
  branches() {
    return this.request("security/branches", z.array(z.object({ id: z.uuid(), code: z.string(), name: z.string(), timezone: z.string(), active: z.boolean() })));
  }
  readiness() {
    return this.request("security/readiness", z.object({
      organization: z.object({ code: z.string(), name: z.string(), currency: z.string() }).nullable(),
      checks: z.array(z.object({ id: z.string(), label: z.string(), complete: z.boolean() })),
      readyForPos: z.boolean(),
      next: z.string().nullable(),
    }));
  }
  createBranch(input: unknown) {
    return this.request("security/branches", z.object({ id: z.uuid(), code: z.string(), name: z.string(), timezone: z.string(), active: z.boolean() }), "POST", input);
  }
  updateUserProfile(id: string, input: { email: string; displayName: string }) {
    return this.request("security/users/" + id, z.object({ id: z.uuid(), email: z.email(), displayName: z.string(), active: z.boolean() }), "PATCH", input);
  }
  updateBranch(id: string, input: unknown) {
    return this.request("security/branches/" + id, z.object({ id: z.uuid(), code: z.string(), name: z.string(), timezone: z.string(), active: z.boolean() }), "PATCH", { ...(input as object), id });
  }
  updateTerminal(id: string, code: string) {
    return this.request("security/terminals/" + id, z.object({id:z.uuid(),branchId:z.uuid(),code:z.string()}), "PATCH", {code});
  }
  login(input: unknown) {
    return this.request(
      "auth/login",
      loginResponseSchema,
      "POST",
      input,
      false,
    );
  }
  challenge(code: string) {
    return this.request(
      "auth/mfa/challenge",
      resultSchema,
      "POST",
      { code },
      false,
    );
  }
  logout() {
    return this.request("auth/logout", resultSchema, "POST", {}, false);
  }
  enrollMfa(password: string) {
    return this.request(
      "auth/mfa/enroll",
      mfaEnrollmentResponseSchema,
      "POST",
      { password },
    );
  }
  confirmMfa(code: string) {
    return this.request(
      "auth/mfa/confirm",
      recoveryCodesResponseSchema,
      "POST",
      { code },
    );
  }
  mutate(path: string, body: unknown = {}) {
    return this.request(path, resultSchema, "POST", body);
  }
}
