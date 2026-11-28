import { spawnSync } from "node:child_process";
const result = spawnSync(process.execPath,["scripts/run-pos-auth-e2e.mjs"],{env:{...process.env,UI_AUDIT:"1",SECURITY_ONLY:"1",ERP_ONLY:"0",ERP_ACCEPTANCE:"0",FINANCIAL_ADVANCED:"0",AUTH_ACCEPTANCE_ONLY:"0"},stdio:"inherit"});
if(result.error) throw result.error;
process.exitCode=result.status ?? 1;
