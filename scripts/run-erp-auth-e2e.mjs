import { spawnSync } from "node:child_process";

// Reuse the owned-resource lifecycle and real MFA sessions from the POS runner.
const result = spawnSync(process.execPath, ["scripts/run-pos-auth-e2e.mjs"], {
  env: { ...process.env, UI_AUDIT: "1", FINANCIAL_ADVANCED: "1", ERP_ACCEPTANCE: "1", ERP_ONLY: "1" },
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
