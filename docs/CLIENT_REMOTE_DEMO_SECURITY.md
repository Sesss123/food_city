# Temporary Remote Demo Security Profile

## Implemented local controls

- The reverse proxy binds to `127.0.0.1`; the production API also binds to
  `127.0.0.1`. PostgreSQL and Redis remain private in the isolated demo Compose
  project and publish ports only on loopback.
- The proxy serves only the built Admin, POS, and Warehouse bundles on
  `/admin/`, `/pos/`, and `/warehouse/`; API and Socket.IO traffic is forwarded
  to the loopback API. Unknown paths and unapproved Host headers are rejected.
- The proxy overwrites client-supplied `X-Forwarded-For`, sets forwarded host
  and protocol values itself, and trusts `CF-Connecting-IP` only when the Host
  exactly matches the optional configured public origin.
- `REMOTE_PUBLIC_ORIGIN` must be a single exact HTTPS origin. When supplied at
  profile startup, it is added to the API's exact CORS origins, public URL, and
  proxy host allowlist. Wildcard CORS is not used.
- The API uses production configuration, loopback binding, and loopback-only
  trusted proxy behavior. Browser acceptance verified the `__Host-` session
  cookie with Secure, HttpOnly, SameSite Strict, and `/` path attributes.
- Swagger is disabled in the production profile. Password authentication,
  password step-up, CSRF, RBAC, branch/tenant checks, rate limits, session
  expiry, and audit logging remain enabled. Authenticator/TOTP is disabled in
  the demo profile at the user's request.
- Runtime environment, demo credentials, logs, and Playwright artifacts remain
  outside the repository in `%LOCALAPPDATA%\RetailNex\ClientDemo`.
- Cloudflare Tunnel is not started. No service is currently exposed publicly.

## Local verification evidence

- `pnpm demo:remote status`: proxy home 302; Admin, POS, Warehouse, and API
  readiness routes successful.
- The earlier `pnpm test:demo:remote:browser` run (before TOTP removal) passed
  3/3 browser tests using password/TOTP. After the profile changed to
  password-only, only the local Admin login, password step-up, and logout flow
  has been rerun; the complete remote-profile suite remains unverified.
- Browser assertions verified secure cookie attributes and that `/api/docs`
  returns 404.
- Socket.IO `/health` namespace handshake was tested through the proxy.
- A Host header outside the configured allowlist was rejected with HTTP 421.
- `pnpm typecheck` and `pnpm lint` passed after final code changes.

## Cloudflare controls still required

Before starting a tunnel:

1. Configure an Access application/policy or an email-allowlisted temporary
   tunnel for the explicitly approved client identity.
2. Verify that the policy gates every application route, including `/api/` and
   WebSocket upgrades. The application demo now uses password-only login; do
   not publish it until the client access policy and its additional controls
   have been reviewed and verified.
3. Set the exact public HTTPS origin using `REMOTE_PUBLIC_ORIGIN` before
   starting `pnpm demo:remote start`.
4. Obtain explicit approval to expose the endpoint. A random tunnel URL is not
   sufficient access control.
5. From a separate client network/browser, verify HTTPS, Access, password
   authentication, CSRF,
   application routes, API, WebSocket, and absence of mixed-content errors.
6. Revoke client access, stop the owned tunnel process, and verify all public
   URLs are unreachable.

Cloudflare Access, public TLS, external browser behavior, tunnel revocation,
and public shutdown have not been tested. Keep the decision **REMOTE DEMO
BLOCKED** until they are verified. This is not production-readiness approval.

## Secret and account handling

- Use a dedicated synthetic client account with only the minimum demo
  permissions; do not provide system-owner credentials.
- Keep passwords, tunnel tokens, and environment files out of Git,
  screenshots, chat, and public documentation.
- Rotate or disable the temporary client identity after the demonstration.
- Inspect only redacted logs. Do not publish API logs or runtime state files.
