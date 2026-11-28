import { spawnSync } from "node:child_process";

const result = spawnSync(process.execPath, ["scripts/native-onboarding-e2e.mjs"], {
  env: { ...process.env, AUTH_POS_SMOKE: "1", UI_AUDIT: "1", SECURITY_ONLY: "1", OFFLINE_CONFLICT_UI: "1" },
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
