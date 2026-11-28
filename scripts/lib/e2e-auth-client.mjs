/* global fetch, URL */
/** Production-contract authentication client for disposable E2E tests. */
export function createAuthClient(baseUrl, origin, onSetCookie = () => {}) {
  const cookies = new Map();
  let csrfToken = "";
  const currentCsrfCookie = () => cookies.get("__Host-retail_csrf") ?? cookies.get("retail_csrf") ?? "";
  const cookieHeader = () => [...cookies].map(([k,v]) => `${k}=${v}`).join("; ");
  async function request(path, options = {}) {
    const headers = { ...(options.headers ?? {}) };
    const cookie = cookieHeader(); if (cookie) headers.cookie = cookie;
    if (options.method && options.method !== "GET") {
      headers.origin ??= origin;
      headers["x-csrf-token"] ??= csrfToken || currentCsrfCookie();
    }
    if (options.body) headers["content-type"] = "application/json";
    const response = await fetch(new URL(`/api/v1/${path}`, baseUrl), { ...options, headers });
    const setCookies = response.headers.getSetCookie?.() ?? (response.headers.get("set-cookie") ? [response.headers.get("set-cookie")] : []);
    for (const value of setCookies) onSetCookie(value);
    for (const value of setCookies) { const [pair] = value.split(";"); const i = pair.indexOf("="); if (i > 0) cookies.set(pair.slice(0, i), pair.slice(i + 1)); }
    const rotatedCsrf = currentCsrfCookie();
    if (rotatedCsrf) csrfToken = rotatedCsrf;
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`${options.method ?? "GET"} ${path} -> ${response.status} ${JSON.stringify(body)}`);
    return body;
  }
  return {
    cookies,
    cookieHeader,
    currentCsrfToken: () => csrfToken || currentCsrfCookie(),
    async authenticate({ organization, email, password, secret, deviceName, branchId }) {
      const csrf = await request("auth/csrf");
      csrfToken = csrf.csrfToken;
      const login = await request("auth/login", { method: "POST", body: JSON.stringify({ organization, email, password, deviceName, ...(branchId ? { branchId } : {}) }) });
      if (login.mfaRequired) await request("auth/mfa/challenge", { method: "POST", body: JSON.stringify({ code: secret }) });
      const me = await request("auth/me");
      return { login, me, csrfToken: csrf.csrfToken };
    },
    request,
    async stepUp({ password, code }) { return request("auth/step-up", { method: "POST", body: JSON.stringify({ password, code }) }); }
  };
}
