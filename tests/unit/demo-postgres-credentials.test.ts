import { expect, test, vi } from "vitest";
import { firstAuthenticatedPostgresCandidate } from "../../scripts/lib/demo-postgres-credentials.mjs";

test("demo PostgreSQL credential selection keeps the active credential when it authenticates", async () => {
  const authenticate = vi.fn(async (password: string) => password === "active-demo-secret");
  const result = await firstAuthenticatedPostgresCandidate([
    { password: "active-demo-secret", source: "current" },
    { password: "old-demo-secret", source: "backup" },
  ], authenticate);

  expect(result?.source).toBe("current");
  expect(authenticate).toHaveBeenCalledTimes(1);
});

test("demo PostgreSQL credential selection recovers only a credential verified by the database", async () => {
  const authenticate = vi.fn(async (password: string) => password === "matching-volume-secret");
  const result = await firstAuthenticatedPostgresCandidate([
    { password: "stale-runtime-secret", source: "current" },
    { password: "matching-volume-secret", source: "backup" },
    { password: "unrelated-secret", source: "backup" },
  ], authenticate);

  expect(result).toEqual({ password: "matching-volume-secret", source: "backup" });
  expect(authenticate).toHaveBeenCalledTimes(2);
});

test("demo PostgreSQL credential selection fails closed if no retained credential authenticates", async () => {
  const result = await firstAuthenticatedPostgresCandidate([
    { password: "stale-runtime-secret", source: "current" },
    { password: "unrelated-secret", source: "backup" },
  ], async () => false);

  expect(result).toBeUndefined();
});
