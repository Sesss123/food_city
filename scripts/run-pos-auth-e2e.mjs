import { spawnSync } from "node:child_process";
const result = spawnSync(process.execPath, ["scripts/native-onboarding-e2e.mjs"], { env: { ...process.env, AUTH_POS_SMOKE: "1" }, stdio: "inherit" });
process.exitCode = result.status ?? 1;
