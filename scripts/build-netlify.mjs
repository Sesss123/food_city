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

const publishDirectory = ".netlify-site";
const sharedDashboards = app === "pos-web";
const dashboards = sharedDashboards
  ? [["pos-web", "/"], ["admin-web", "/admin/"], ["warehouse-web", "/warehouse/"]]
  : [[app, "/"]];

for (const [dashboard, basePath] of dashboards) {
  const filter = `@retail/${dashboard}...`;
  const env = {
    ...process.env,
    VITE_MFA_ENABLED: process.env.VITE_MFA_ENABLED ?? "false",
    VITE_REMOTE_BASE_PATH: basePath,
    VITE_SHARED_DASHBOARDS: String(sharedDashboards),
  };
  const result = process.platform === "win32"
    ? spawnSync(`pnpm --filter ${filter} build`, { shell: true, stdio: "inherit", env })
    : spawnSync("pnpm", ["--filter", filter, "build"], { stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);

  const target = publishDirectory + basePath;
  mkdirSync(target, { recursive: true });
  cpSync(`apps/${dashboard}/dist`, target, { recursive: true });
}

const redirects = [`/api/*  ${api.origin}/api/:splat  200`];
if (sharedDashboards) {
  redirects.push(
    "/admin  /admin/index.html  200",
    "/admin/*  /admin/index.html  200",
    "/warehouse  /warehouse/index.html  200",
    "/warehouse/*  /warehouse/index.html  200",
  );
}
redirects.push("/*  /index.html  200");
writeFileSync(
  `${publishDirectory}/_redirects`,
  redirects.join("\n") + "\n",
);
