import { expect, test } from "vitest";
import { totp } from "../../scripts/lib/e2e-totp.mjs";

test("disposable MFA generator matches the six-digit RFC 6238 SHA-1 vector", () => {
  expect(totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 1)).toBe("287082");
});
