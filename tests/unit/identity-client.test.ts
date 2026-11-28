import { afterEach, describe, expect, it, vi } from "vitest";
import { IdentityApi } from "../../packages/api-client/src/identity.js";
afterEach(() => vi.unstubAllGlobals());

describe("typed enrollment client", () => {
  it("preserves the global fetch receiver required by browser implementations", async () => {
    const response = {
      secret: "JBSWY3DPEHPK3PXP",
      uri: "otpauth://totp/Test",
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    };
    const nativeFetch = vi.fn(function (
      this: unknown,
      input: RequestInfo | URL,
    ) {
      if (this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(
        Response.json(
          String(input).endsWith("/auth/csrf")
            ? { csrfToken: "fixture" }
            : response,
        ),
      );
    });
    vi.stubGlobal("fetch", nativeFetch);
    expect(
      await new IdentityApi("http://localhost").enrollMfa("fixture-password"),
    ).toEqual(response);
    expect(nativeFetch).toHaveBeenCalledTimes(2);
  });
  it("rejects malformed enrollment deadlines instead of displaying an unbounded secret", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ csrfToken: "fixture" }))
      .mockResolvedValueOnce(
        Response.json({
          secret: "JBSWY3DPEHPK3PXP",
          uri: "otpauth://totp/Test",
          expiresAt: "never",
        }),
      );
    await expect(
      new IdentityApi("http://localhost", transport).enrollMfa("test-password"),
    ).rejects.toThrow();
  });
  it("rejects incomplete recovery code sets", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ csrfToken: "fixture" }))
      .mockResolvedValueOnce(Response.json({ recoveryCodes: ["too-short"] }));
    await expect(
      new IdentityApi("http://localhost", transport).confirmMfa("123456"),
    ).rejects.toThrow();
  });
});
