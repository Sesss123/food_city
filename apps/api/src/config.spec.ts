import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSecretFiles } from "./config.js";

describe("file-backed deployment secrets", () => {
  let directory: string | undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("loads a mounted secret value and removes the file reference", () => {
    directory = mkdtempSync(join(tmpdir(), "retail-secret-"));
    const path = join(directory, "csrf");
    writeFileSync(path, `${"a".repeat(64)}\n`, { mode: 0o600 });
    const environment: Record<string, string | undefined> = { IDENTITY_CSRF_KEY_FILE: path };
    expect(resolveSecretFiles(environment)).toEqual({ IDENTITY_CSRF_KEY: "a".repeat(64) });
  });

  it("rejects mixed inline and file configuration without exposing values", () => {
    const secret = "do-not-leak-this";
    expect(() => resolveSecretFiles({ IDENTITY_CSRF_KEY: secret, IDENTITY_CSRF_KEY_FILE: "unused" }))
      .toThrow("Conflicting secret configuration for IDENTITY_CSRF_KEY");
    try {
      resolveSecretFiles({ IDENTITY_CSRF_KEY: secret, IDENTITY_CSRF_KEY_FILE: "unused" });
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });

  it("reports an unreadable secret by variable name only", () => {
    const secretPath = join(tmpdir(), "retail-missing-secret-value");
    expect(() => resolveSecretFiles({ DATABASE_URL_FILE: secretPath }))
      .toThrow("Unable to read configured secret file for DATABASE_URL");
  });
});
