import { URL } from "node:url";
import { createAuthClient } from "./e2e-auth-client.mjs";

export function createBrowserAuthBridge(baseUrl, origin) {
  const jar = new Map();
  const client = createAuthClient(baseUrl, origin, header => {
    const cookie = browserCookie(header, baseUrl);
    jar.set(`${cookie.domain}:${cookie.path}:${cookie.name}`, cookie);
  });
  return { client, storageState: () => ({ cookies: [...jar.values()], origins: [] }) };
}

/** Renew an existing real browser session through the production step-up endpoint. */
export async function refreshBrowserStepUp(context, baseUrl, origin, identity, code) {
  const issued = [];
  const client = createAuthClient(baseUrl, origin, header => issued.push(browserCookie(header, baseUrl)));
  for (const cookie of await context.cookies(baseUrl)) client.cookies.set(cookie.name, cookie.value);
  await client.request("auth/csrf");
  await client.stepUp({ password: identity.password, code });
  if (issued.length) await context.addCookies(issued);
}
/** Copy the actual Set-Cookie attributes, including HttpOnly and SameSite. */
export function browserCookie(header, origin) {
  const [pair, ...attributes] = header.split(";");
  const separator = pair.indexOf("=");
  const cookie = { name: pair.slice(0, separator), value: pair.slice(separator + 1), domain: new URL(origin).hostname, path: "/", secure: false, httpOnly: false, sameSite: "Lax" };
  for (const attribute of attributes) {
    const [key, ...values] = attribute.trim().split("=");
    const value = values.join("=");
    switch (key.toLowerCase()) {
      case "domain": cookie.domain = value; break;
      case "path": cookie.path = value; break;
      case "secure": cookie.secure = true; break;
      case "httponly": cookie.httpOnly = true; break;
      case "expires": cookie.expires = Date.parse(value) / 1000; break;
      case "max-age": cookie.expires = Date.now() / 1000 + Number(value); break;
      case "samesite": cookie.sameSite = value[0].toUpperCase() + value.slice(1).toLowerCase(); break;
    }
  }
  return cookie;
}
