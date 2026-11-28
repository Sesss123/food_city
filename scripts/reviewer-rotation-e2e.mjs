import { spawnSync } from "node:child_process";
const result = spawnSync(process.platform === "win32" ? "node.exe" : "node", ["scripts/native-onboarding-e2e.mjs"], { stdio: "inherit", shell: process.platform === "win32", env: { ...process.env, AUTH_ACCEPTANCE_ONLY: "1", AUTH_ROTATION_ONLY: "1" } });
process.exit(result.status ?? 1);
