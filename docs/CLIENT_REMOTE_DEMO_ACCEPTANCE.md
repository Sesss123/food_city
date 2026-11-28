# Remote Demo Acceptance — Local Preparation

This report covers local production-mode serving preparation only. It does not
certify a public remote demo or production deployment.

| Requirement | Result | Evidence |
|---|---|---|
| Local isolated demo services | PASS | `pnpm demo:remote start`; isolated demo Compose PostgreSQL/Redis, 17 migrations already current, idempotent synthetic seed assertions passed |
| Production Admin/POS/Warehouse assets | PASS | Built by `pnpm demo:remote start`; Vite assets use `/admin/`, `/pos/`, `/warehouse/` base paths |
| Single local reverse proxy | PASS | `http://localhost:61102`, bound to loopback only |
| Admin route and assets | PASS | `/admin/` HTTP 200; real browser authenticated catalog workflow passed |
| POS route and API | PASS | `/pos/` HTTP 200; real browser authenticated shift reuse, barcode lookup, cash checkout and receipt workflow passed |
| Warehouse route and API | PASS | `/warehouse/` HTTP 200; real browser authenticated inventory/stock workflow passed |
| API reverse proxy and health | PASS | `/api/v1/health/ready` HTTP 200 |
| WebSocket proxy path | PASS | Socket.IO `/health` namespace handshake passed through `/socket.io/` after optional-header fix |
| Host allowlist | PASS | Unknown Host rejected with HTTP 421; only local origin and optional exact configured HTTPS origin accepted |
| Swagger/dev docs | PASS | `/api/docs` returns 404 in remote production profile |
| Secure production session cookie | PASS | Browser asserted `__Host-retail_session`, Secure, HttpOnly, SameSite Strict, path `/` |
| Application authentication | PARTIALLY VERIFIED | Earlier remote-profile browser run used password/TOTP; after the profile changed to password-only, local Admin login/password step-up passed, but remote-profile Admin/POS/Warehouse E2E has not been rerun |
| POS financial side effect | PASS | Browser acceptance asserted a newly created sale, one tender, expected total/tax/change, and one-unit stock deduction in isolated PostgreSQL |
| Lint | PASS | `pnpm lint` exit 0 after proxy and test fixes |
| Typecheck | PASS | `pnpm typecheck` exit 0 (12 tasks successful) |
| Remote browser suite | PASS | `pnpm test:demo:remote:browser` exit 0; 3/3 passed after final restart |
| Public Cloudflare Tunnel | NOT TESTED | No tunnel process started by design |
| Cloudflare Access/email allowlist | BLOCKED | Cloudflare policy/client identity not configured or tested |
| Public HTTPS availability | NOT TESTED | No public URL exists |
| Independent remote client browser | NOT TESTED | Requires approved public exposure and Access policy |
| Remote access revocation and public shutdown | NOT TESTED | No external client access created |

## Current local endpoints

The running profile currently reports:

- Proxy home: `http://localhost:61102/`
- Admin: `http://localhost:61102/admin/`
- POS: `http://localhost:61102/pos/`
- Warehouse: `http://localhost:61102/warehouse/`
- API readiness: `http://localhost:61102/api/v1/health/ready`

Port assignments can change after a restart. `pnpm demo:remote status` is the
source of truth.

## Executed commands and exit codes

| Command | Exit | Result |
|---|---:|---|
| `pnpm demo:remote stop` | 0 | Stopped owned API; skipped stale proxy PID because it was no longer the recorded process; kept DB volumes |
| `pnpm demo:remote start` | 0 | Migrations current; seed passed; API and three production frontend builds completed; profile restarted on port 61102 |
| `pnpm demo:remote status` | 0 | Home 302; Admin/POS/Warehouse/API health all returned expected HTTP success |
| Local Socket.IO namespace handshake through proxy | 0 | WebSocket open and `/health` namespace handshake completed |
| `pnpm test:demo:remote:browser` (first run) | 1 | 2 passed; cashier test exposed an asynchronous current-shift UI race; screenshot/trace captured |
| `pnpm test:demo:remote:browser` (after fix) | 0 | 3 passed |
| `pnpm typecheck` | 0 | 12 successful tasks |
| `pnpm lint` | 0 | Passed |

The cashier E2E was fixed to wait for either the loaded open-shift state or the
opening-float form, and to reuse an existing open shift. This avoids a race on
repeated demos without changing POS business rules.

## Cleanup and exposure state

- Demo PostgreSQL/Redis remain isolated and loopback-bound.
- No unrelated Docker resources were removed.
- No Cloudflare process or public tunnel was started.
- The local remote-serving profile remains running for evaluation.
- `pnpm demo:remote stop` stops only the owned API/proxy processes;
  `pnpm demo:stop` then stops the private database containers while preserving
  their volumes.

## Decision

**REMOTE DEMO BLOCKED for client access; local remote-serving preparation PASS.**
Do not share a public URL yet. Before external exposure, configure Cloudflare
Access for the approved client, set the exact `REMOTE_PUBLIC_ORIGIN`, and obtain
the owner's explicit approval to start the tunnel. Public HTTPS, Access,
independent-browser business flows, and post-revocation unreachability must then
be tested before calling the remote demo ready.
