# Client Demo Acceptance

This acceptance records the isolated local demo run on 2026-11-06. It is not
production certification.

## 2026-11-07 authentication change

The local demo now runs without Authenticator/TOTP. Password-only login and
password step-up were exercised through the real browser at the local Admin
frontend; the MFA challenge did not run, step-up and logout returned HTTP 200,
and the MFA enrollment route redirected away. The earlier full Admin/Warehouse/
POS acceptance below was executed before this authentication change and used
TOTP; it has not yet been rerun end-to-end under password-only demo auth.

## Result

**DEMO READY for the demonstrated local workflows, with the limitations in
`CLIENT_DEMO_KNOWN_LIMITATIONS.md`.** The demo was started using a separate
PostgreSQL/Redis Compose project and synthetic organization data. Nothing was
connected to production.

## Startup and health

| Check | Result | Evidence |
|---|---|---|
| Dedicated PostgreSQL and Redis | PASS | `pnpm demo:start`; demo-only Compose project and dedicated volumes |
| Migrations and API readiness | PASS | Startup completed; `/api/v1/health/ready` returned HTTP 200 |
| Admin frontend | PASS | `pnpm demo:status`; HTTP 200 at `http://127.0.0.1:61724` |
| POS frontend | PASS | `pnpm demo:status`; HTTP 200 at `http://127.0.0.1:61723` |
| Warehouse frontend | PASS | `pnpm demo:status`; HTTP 200 at `http://127.0.0.1:61725` |
| Demo seed | PASS | 2 branches, 4 users, 2 terminals, 3 products, 6 branch catalog rows, 120.000 opening units, 1 supplier, 1 draft PO |

The runner allocates ports dynamically. These URLs describe the currently
running instance; `pnpm demo:start` prints the current URLs after a restart.

## Real authenticated browser acceptance

Command: `pnpm test:demo:browser`  
Exit code: **0**  
Result: **3 passed, 0 failed**, executed in installed Google Chrome against the
actual frontends and API. No POS API responses were intercepted.

| Browser workflow | Result | Assertions |
|---|---|---|
| Admin login, catalog navigation and branch catalog (2026-11-06) | PASS | Real password + TOTP MFA at that time; authenticated `/auth/me`; demo rice appears active in the branch catalog |
| Warehouse login and stock view (2026-11-06) | PASS | Real password + TOTP MFA at that time; authenticated `/auth/me`; seeded branch stock is visible |
| Cashier POS cash sale (2026-11-06) | PASS | Real password + TOTP MFA at that time; terminal selection; shift open/resume; barcode lookup; cart; cash tender; receipt; PostgreSQL sale/payment/tax/change/stock movement assertions |
| Password-only Admin login + password step-up (2026-11-07) | PASS | Real Chrome browser; lowercase organization normalization; no MFA challenge; `/auth/login`, `/auth/me`, `/auth/step-up`, and logout succeeded; enrollment route hidden |

Cash sale database assertions confirmed one additional sale for the run,
quantity decreased by 1.000, one sale stock movement, one tender, total LKR
320.00, tax LKR 23.70, and change LKR 180.00 from LKR 500.00 tender. The test
uses before/after database state so the seeded persistent demo can be rerun.

The Admin and Warehouse browser tests completed; the POS browser test performed
the sale and financial database assertions. Browser failure screenshots/traces
from earlier test iterations are retained under
`%LOCALAPPDATA%\RetailNex\ClientDemo\playwright-results`; those earlier
failures were test timing/locator/expectation defects and were corrected. The
final browser run passed.

## Automated regression

All commands ran from the repository root. Complete output is retained under
`%LOCALAPPDATA%\RetailNex\ClientDemo\regression`.

| Command | Exit | Result |
|---|---:|---|
| `pnpm typecheck` | 0 | PASS |
| `pnpm lint` | 0 | PASS |
| `pnpm build` | 0 | PASS |
| `pnpm test` (first run) | 0 | 19 files, 115 tests passed |
| `pnpm test:offline` | 0 | 1 file, 12 tests passed |
| `pnpm test` (repeat) | 0 | 19 files, 115 tests passed |
| `pnpm test:demo:browser` | 0 | 3 authenticated real-browser tests passed |

## Not part of this acceptance

Refund, shift close, finance reporting, offline disconnect/reconnect, provider
payments, physical printer/terminal hardware, and production deployment were
not executed as part of this demo browser run. See the known limitations and
the scripted presentation flow before promising those behaviors live.

## Current service state

The demo remains running for presentation. Latest `pnpm demo:status` returned
HTTP 200 for the API and all three frontends. Stop it with `pnpm demo:stop`;
the isolated demo database volume is preserved.
