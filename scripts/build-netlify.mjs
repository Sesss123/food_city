import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";

const app = process.env.NETLIFY_RETAIL_APP || "pos-web";
if (!["pos-web", "admin-web", "warehouse-web"].includes(app)) {
  throw new Error("NETLIFY_RETAIL_APP must be pos-web, admin-web, or warehouse-web");
}

const rawOrigin = process.env.RETAIL_API_ORIGIN;
const api = URL.parse(rawOrigin ?? "");
if (api?.protocol !== "https:" || api.origin !== rawOrigin) {
  throw new Error("RETAIL_API_ORIGIN must be the API's HTTPS origin without a trailing slash");
}

const filter = `@retail/${app}...`;
const buildEnvironment = {
  ...process.env,
  VITE_MFA_ENABLED: process.env.VITE_MFA_ENABLED ?? "false",
};
const result = process.platform === "win32"
  ? spawnSync(`pnpm --filter ${filter} build`, { shell: true, stdio: "inherit", env: buildEnvironment })
  : spawnSync("pnpm", ["--filter", filter, "build"], { stdio: "inherit", env: buildEnvironment });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const publishDirectory = ".netlify-site";
mkdirSync(publishDirectory, { recursive: true });
cpSync(`apps/${app}/dist`, publishDirectory, { recursive: true });
writeFileSync(
  `${publishDirectory}/_redirects`,
  `/api/*  ${api.origin}/api/:splat  200\n/*  /index.html  200\n`,
);
