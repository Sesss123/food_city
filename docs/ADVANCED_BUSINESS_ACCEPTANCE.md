# Advanced business acceptance checkpoint

This report records executed evidence, not a release certification.

## P0 security key-rotation and migration-hardening acceptance — 2026-11-06

**Scope:** local disposable acceptance only. No production credentials, databases,
devices, or infrastructure were accessed. Production rollout remains **NO-GO**;
hosted staging deployment remains **BLOCKED**.

### Implemented

- MFA ciphertext now supports versioned AES-256-GCM envelopes bound to the key ID
  and account identity. Legacy ciphertext remains readable, unknown IDs and
  authentication-tag failures fail closed, and a resumable migration rewrites
  MFA secrets in locked batches with a durable cursor and per-row transactions.
- Recovery-code hashes are versioned for new codes. Existing one-way recovery
  hashes cannot be re-encrypted; users with legacy codes must regenerate them
  before the legacy MFA key is retired.
- CSRF signatures accept the configured retained-key overlap and issue with the
  active key. Throttle identifiers remain stable during rotation.
- Audit records retain their historical hashes. New non-legacy-key records bind
  the key ID into the chain hash; verification selects the retained key for each
  record. A guarded, step-up- and CSRF-protected transition endpoint emits an
  immutable `security.audit.key.rotation` event.
- Offline authorization verification rejects unknown/retired key IDs while
  preserving edge trust-key overlap and terminal revocation checks.
- Mounted secret files support keyring configuration. Logs redact signing-key
  environment values. A rotation runbook documents activation, migration,
  verification, retirement, emergency recovery, and rollback compatibility.

### Executed evidence

| Command | Exit | Result |
|---|---:|---|
| `pnpm test` | 0 | 115 tests passed across 19 files |
| `pnpm test:offline` | 0 | 12 offline journal/security tests passed, including old/new signing-key overlap and retirement rejection |
| `pnpm test:security` | 0 | Disposable security suite and real API key-rotation acceptance passed; 13 rotation assertions |
| `pnpm test:native` | 0 | Disposable PostgreSQL/Redis native workflow passed with 17 migrations |
| `pnpm test:offline:e2e` | 0 | Disposable real API/edge workflow passed with 17 migrations; revocation, expiry, conflict, rollback, lost-ack and retry cases passed |
| `pnpm test:staging` | 0 | 11 staging preflight assertions passed; Compose model rendered without starting services |
| `pnpm typecheck` | 0 | All 12 workspace tasks passed |
| `pnpm lint` | 0 | Passed |
| `pnpm build` | 0 | All 8 workspace tasks passed; Vite reports its existing large-chunk advisory |
| `pnpm db:validate` | 0 | Prisma schema valid |

The key-rotation runner injected a PostgreSQL failure before migration commit:
the migration exited 1 as expected and left no partial ciphertext rewrite or
cursor advance. Resume then exited 0, converted six synthetic MFA credentials,
and a repeated migration exited 0 without changing them. The real API flow
completed login (200), MFA (200), session check (200), step-up (200), API restart,
old-session/CSRF overlap refresh (200), audit key transition (201), and audit
verification (200). Database assertions confirmed legacy and active key IDs in
the chain and a persisted transition event. The runner reported disposable
container, volume, and network cleanup confirmed.

### Exact scope and limitations

- Existing sessions are opaque random credentials stored as hashes; this codebase
  does not issue JWTs or signed session tokens, so there is no JWT signing key to
  rotate. CSRF is the applicable HMAC-signed browser token and is covered above.
- Offline device authorization already carries a `keyId`. The suite verifies
  edge key overlap and retired-key rejection; provisioning a new trust key across
  a physical terminal fleet was not tested.
- Keep old MFA keys until the resumable migration completes, all legacy recovery
  codes are regenerated, queued legacy reset-mail ciphertext is drained, and
  backups/rollback windows no longer need the old format. Historical audit
  verification keys must be retained for as long as those records are verified.
- The acceptance simulates a database crash point and restarts the API, but does
  not exercise a concurrently deployed old application binary or provider-managed
  KMS/PITR. Concurrent production MFA traffic, real device-fleet rollout, hosted
  alert delivery, and hardware/provider integrations remain unverified.
- Local implementation and disposable tests passing do not make staging or
  production GO. Hosted staging deployment and production rollout remain
  **BLOCKED / NO-GO** pending external infrastructure, secret-manager, device,
  operational, and business acceptance.

## Executed financial browser milestone

Command: `UI_AUDIT=1 FINANCIAL_ADVANCED=1 node scripts/run-pos-auth-e2e.mjs` (PowerShell sets both `$env:` variables).

Accounting-enabled run: exit 0, seven real authenticated Playwright tests passed.
Logs: `%TEMP%/retail-financial-posted-ledger.log` and final rerun
`%TEMP%/retail-final-authenticated.log` (7/7, exit 0).

The browser selected the real terminal, scanned a product, increased quantity to two,
completed a 200.00 cash sale with 300.00 tender, requested two separate partial
refunds of one item each, approved each through a separate supervisor browser
context, committed both refunds, and closed the shift with counted cash 100.00.
No POS API responses were intercepted.

Direct disposable PostgreSQL result:

```json
{"sales":2,"total":"299.0000","refunded":"299.0000","stock":"5.000","variance":"0.0000"}
```

The second sale uses price 100.00, 10% approved discount and 10% exclusive tax:
90.00 taxable base + 9.00 tax = 99.00 total. Tender 200.00 gives 101.00 change.
It is fully refunded and its shift closes with expected 100.00, counted 95.00,
variance -5.00. The first shift remains zero variance.

Executed negative cases: consumed-quote duplicate returns rejected; exact-key replay
returns the original refund ID without another posting; excess quantity rejected;
an independently approved but expired approval rejected; a real restricted cashier
denied refund access; another branch's shift/terminal denied the original refund.
The expiry test changes only the disposable approval's expiry metadata to simulate
elapsed time. It never changes sales, payments, refunds, stock or journal records.

Exact cardinalities: two sale lines, quantity sold/returned 3.000, two payments,
tender 500.0000, change 201.0000, three refund records, two stock deductions, three
stock restorations, three completed-refund audit events. Accounting is enabled
through real finance APIs before stock receipt: two posted sale journals, three
posted refund journals, no unbalanced journals, output-tax credit/debit 9.0000,
inventory ledger value 250.0000. Manual cash movements are correctly absent (zero).

The initial attempt failed API readiness before browser execution. The lifecycle
now launches the local tsx CLI through Node directly and uses bounded readiness.
The subsequent run passed and removed its owned containers, volumes and network.

## Phase matrix

| Phase | Implemented | Native DB | Real browser | Status | Remaining acceptance |
|---|---|---|---|---|---|
| 0 Infrastructure | Shared lifecycle and legitimate MFA/CSRF cookie bridge | Disposable PostgreSQL/Redis and 14 migrations | Smoke passes | VERIFIED COMPLETE for smoke scope | Least-privilege cashier coverage remains separate |
| 1 POS financial | Financial edge cases and ledger assertions implemented | Exact amounts/cardinalities and posted journals passed | Seven-test suite, all requested financial cases passed | VERIFIED COMPLETE for requested financial acceptance | No release certification |
| 2 Staff/terminal | Terminal edit/details, status/revocation safety and existing staff workflows integrated | Lifecycle, authorization, audit and overlapping lock-order assertions passed | Two real authenticated tests passed: staff lifecycle and terminal/security lifecycle | VERIFIED COMPLETE for tested core online lifecycle | Exhaustive per-role UI/accessibility matrices and offline revocation certification remain separate |
| 3 Procurement | Existing modules reused; independent payment-authorizer fixture added | Actual PostgreSQL invoice/AP/settlement/audit assertions passed | Supplier → requisition/PO approval → GRN → invoice → partial/full settlement passed | VERIFIED COMPLETE for core lifecycle | Partial/tolerance GRNs and returns/credits have embedded SQL coverage, not this browser slice |
| 4 Warehouse | Modal lifecycle corrected | Actual PostgreSQL stock, transfer, count and adjustment assertions passed | Independent transfer approval/pick/dispatch/receive and approved count/adjustment passed | VERIFIED COMPLETE for core lifecycle | Partial receipt/loss/cancellation browser edge cases remain outside this slice |
| 5 Finance | Source reconciliation and exact ledger assertions added | Balanced journals, zero AP/GRNI and combined inventory/clearing balances passed | Posted invoice journal and branch trial balance passed | VERIFIED COMPLETE for tested source-to-ledger reconciliation | Fiscal close/reversal/export browser acceptance remains separate |
| 6 Offline | Placeholder replaced; CSRF, replay preparation, integrity/ACK checks implemented | Exactly-one sale/payment/deduction, cash and SQLite assertions passed | Real HTTP/TLS API + separate daemon, no browser offline UI claim | VERIFIED COMPLETE for requested offline vertical slice | Production deployment and device-certificate certification remain separate |
| 7 External integrations | Existing interfaces retained | Not executed | Not executed | BLOCKED for external certification | Real provider sandbox configuration and physical printer |
| 8 UI/accessibility | Existing loading/table/action-label fixes retained | N/A | Navigation and responsive snapshots pass | PARTIALLY IMPLEMENTED | Full keyboard, focus, theme and invalid-input matrix |
| 9 Regression | Existing scripts reused | Three embedded SQL suites plus actual ERP PostgreSQL assertions passed | ERP authenticated test and 12 fixture tests passed | VERIFIED COMPLETE for this ERP milestone | Broader unverified scopes remain identified above; this is not release certification |

## Previous checkpoint regression results (historical)

| Command | Exit | Evidence |
|---|---:|---|
| `pnpm typecheck` | 0 | All 12 tasks succeeded |
| `pnpm lint` | 1 then 0 | Added explicit Node console import for new lifecycle diagnostic; rerun passed |
| `pnpm build` | 0 | Eight tasks succeeded |
| `pnpm test` | 0 | 95 tests, 15 files |
| `pnpm test:pos:sql` | 0 | Embedded PostgreSQL checkout/refund/idempotency/stock/reconciliation |
| `pnpm test:procurement:sql` | 0 | Embedded PostgreSQL PO, GRN, matching, AP and settlement |
| `pnpm test:inventory:sql` | 0 | Embedded PostgreSQL transfers, counts, expiry, ledger and concurrency |
| `pnpm test:finance:sql` | 1 then 0 | Fixture omitted branch_catalog; added its migration and explicit authorized activation; rerun passed |
| `pnpm test:offline` | 0 | Three journal tests |
| `pnpm test:hardware` | 0 | Simulated TCP printer; no physical printer acceptance |
| `pnpm test:security:integration` | 2 | Initially missing disposable test URLs; resolved through wrapper below |
| `node scripts/run-security-acceptance.mjs` | 1 then 0 | Fixed Windows executable quoting and isolated MFA_ENABLED=true; real HTTP/SQL security checks passed, cleanup passed |
| `pnpm test:native` | 0 | Native sale/refund/shift/report assertions and cleanup passed |
| `pnpm test:browser:local` | 0 | 12 fixture browser tests, distinct from authenticated financial browser tests |
| `UI_AUDIT=1 node scripts/run-pos-auth-e2e.mjs` | 0 | Latest six tests passed, direct PostgreSQL financial totals passed, cleanup passed |
| `pnpm test:offline:e2e` | 2, rerun 2 | Initial API readiness timeout; shared bounded readiness fix reached signed authorization/snapshot HTTP 200 and edge startup, then explicit unfinished-work termination |

## Current task final regression (all executed)

| Command | Final exit | Evidence |
|---|---:|---|
| `pnpm typecheck` | 0 | Final atomic quote implementation; 12 tasks successful |
| `pnpm lint` | 0 | Final source state |
| `pnpm build` | 0 | Final source state |
| `pnpm test` | 0 | 96 tests, 15 files |
| `pnpm test:pos:sql` | 0 | Embedded PostgreSQL financial/stock/idempotency/security cases |
| `pnpm test:finance:sql` | 0 | Embedded PostgreSQL balanced journals, tax/refund reversal and immutable postings |
| `pnpm test:offline` | 0 | Four SQLite journal/integrity tests |
| `pnpm test:native` | 0 | Real disposable PostgreSQL/API 13-stage workflow |
| `pnpm test:browser:local` | 0 | 12 fixture tests; not relabeled authenticated |
| `UI_AUDIT=1 FINANCIAL_ADVANCED=1 node scripts/run-pos-auth-e2e.mjs` | 0 | Seven real authenticated tests and posted-ledger/cardinality assertions |
| `pnpm test:offline:e2e` | 0 | Final paired cashier, strict TLS, actual commit timeout, restart, exactly-once PostgreSQL + SQLite checks |

The package has no `test:pos` or `test:finance` aliases. Actual registered `:sql`
scripts above were used, plus native and authenticated browser acceptance.
Commands repeated during debugging are recorded in temporary logs; failed attempts
were not reported as passing. Final logs use `%TEMP%/retail-final-*`,
`%TEMP%/retail-confirmed-*`, `%TEMP%/retail-finish-*` and the offline path below.
All spawned disposable API/edge processes, project containers, networks, volumes,
SQLite files, fixture credentials and TLS keys were cleaned up after their runs.

Finance fixture correction is in `tests/integration/inventory-runtime.mjs` and
`tests/integration/finance-database.mjs`. It does not weaken branch activation policy.
Inventory and procurement SQL suites were rerun after the fixture correction: both exit 0.

Staff acceptance fixes: use accessible combobox locators rather than exact wrapped
label text; assert approval request status before waiting for supervisor UI; give
the disposable native administrator `catalog.read` and `pricing.read` so production
anti-escalation policy permits it to grant the built-in cashier role. Production
permission/approval guards are unchanged. The initially rejected grant was a test
fixture deficit, not an authorization defect.

The staff test is `tests/e2e-auth/staff-workflow.spec.ts`. Native fixture changes are
in `apps/api/src/identity/native-provision.ts`. Shared lifecycle, browser config,
native runner, offline readiness, security diagnostic/wrapper and finance fixture
files were also modified. No production database migration or API endpoint was added.

Browser artifacts now receive unique per-run directories under `test-results/auth-pos-*`.
The final run's exact directory is printed in its log:
`test-results/auth-pos-e7ddff67-436f-419b-972b-bcd39e126f3c` for this task's final run.
Failed traces/screenshots remain separate from later reruns. Final lint exited 0.
Final typecheck initially found the new fixture permission insertion preceding its
role-null guard; moved the guard before insertion and reran: exit 0, all 12 tasks
successful. UI build exited 0. No test process remains intentionally running.

Security root cause: the API process launched from the repository root loaded local
MFA-disabled settings, so its supervisor session could not satisfy approval
consumption's MFA requirement. Explicit MFA_ENABLED=true in the disposable wrapper
restores real MFA and the suite passes. Production guards were not changed.

## Offline execution evidence

The explicit blocker was removed. `pnpm test:offline:e2e` now creates isolated
PostgreSQL/Redis, runs 14 migrations, starts the actual API, authenticates requester
and independent supervisor with MFA/step-up and receives approved GRN stock. It
registers/pairs an actual terminal device with a one-time credential, authenticates
a separate restricted cashier on that device with real MFA/step-up, asserts the
cashier's branch/terminal binding and absence of settings.manage, opens a shift,
issues/verifies Ed25519 artifacts, independently enrolls the trusted public
key and caches artifacts through the separately running daemon's authenticated API.

A disposable HTTPS proxy uses a temporary SAN certificate trusted by the daemon
through NODE_EXTRA_CA_CERTS. Certificate verification is never disabled. Unknown
CA and wrong-hostname requests fail. Central sessions and CSRF authenticate sync;
this is authenticated TLS, not a claim of mTLS or production device certificates.
The API's HTTP listener is reachable only over loopback within this disposable test.

The proxy disconnects edge traffic while cash checkout persists to real SQLite.
PostgreSQL has zero premature sales. The daemon is terminated and restarted with
the same SQLite file; sale and artifact cache survive. On reconnect the proxy lets
central commit and deliberately withholds the first successful response until the
worker's real ten-second request timeout fires. A later retry
receives the original result. A direct replay is safe; changed cash using the same
key receives 409. The final assertion is:

```json
{"sales":1,"payments":1,"stock":"4.000","deductions":1,"outbox":"SYNCED","attempts":3,"lostAckCount":1,"expectedCash":"200.0000"}
```

Attempts can vary with disconnected retry timing; assertions require at least two,
exactly one injected lost acknowledgement and exactly one business posting.
Final log: `%TEMP%/retail-offline-commit-timeout-final.log`, exit 0.
Both offline_sales and edge_outbox final states are asserted SYNCED. Artifact cache
has two verified entries and survives the daemon restart. No central sale exists
while disconnected. SQLite is queried read-only for acceptance assertions.

Bugs fixed: worker omitted CSRF; offline replays generated different quote IDs and
therefore different checkout hashes; initial prepare-key implementation used a
string in a UUID column (corrected to a deterministic UUID). The original quote is
now durably prepared atomically with its quote, using the existing transaction
rather than nested connections. Live session and terminal validation remain.
Worker rejects payload-hash tampering, prevents overlapping local runs and verifies
the acknowledged sale identity. A deterministic tamper regression preserves the
record as CONFLICT before any network request.
The new device-pairing fixture initially omitted CSRF and correctly received 403;
it now obtains a real server-issued CSRF token before pairing and passes.
No MFA, CSRF, RBAC, approval or certificate-verification guard was relaxed.

## Resumable execution

Files changed in this execution:

- `scripts/native-onboarding-e2e.mjs`
- `scripts/offline-e2e.mjs`
- `tests/e2e-auth/business-flows.spec.ts`
- `tests/e2e-auth/tax-full-refund.spec.ts` (new)
- `apps/api/src/identity/native-provision.ts`
- `apps/api/src/pos/checkout.service.ts`
- `apps/api/src/sync/edge-worker.ts`
- `apps/api/src/sync/offline-journal.spec.ts`
- `docs/ADVANCED_BUSINESS_ACCEPTANCE.md`

Regression runs serially to avoid shared resource conflicts. Logs are outside the
repository as `%TEMP%/retail-advanced-<script-name-with-hyphens>.log`.
Unexecuted or failed acceptance must not be inferred from a passing lower-level suite.

No new endpoint or database migration was added. The following execution extends
the ERP browser evidence. Production deployment, provider credentials, physical
printers and the full offline revocation/conflict security matrix remain separate.

## Purchasing, Warehouse and Finance authenticated acceptance — 2026-11-04

**Result: REAL_BROWSER_PASS.** `pnpm test:erp:authenticated` exited **0**.
One cross-module Playwright test passed (3.1 minutes), against the actual NestJS API,
three Vite applications and disposable PostgreSQL/Redis with all 14 migrations.
No ERP API responses were intercepted. Test users completed real CSRF, login, MFA
and step-up; legitimate cookies were transferred through the existing browser bridge.
Two real step-up renewals also succeeded during the workflow. The default production
step-up lifetime and TOTP replay protection were preserved.

### Executed browser workflow

1. Create a supplier; create/submit a requisition and independently approve it.
2. Create/submit its PO and independently approve it under an explicit policy.
3. Create an approved linked GRN and receive four units at cost 50.0000 into a
   real sellable bin, with lot `ERP-LOT`.
4. Create an invoice for 200.0000; a different user performs three-way matching
   and posts it. Open the resulting finance journal in the Admin interface.
5. Create two payment documents of 100.0000. A third authenticated user authorizes
   them, preserving separation from the PO approver/invoice poster. The requester
   uploads disposable text evidence and records each settlement. API and Payables
   UI assertions verify outstanding **100 → 0** against the original **200** invoice.
6. Open the Warehouse stock/lot details and verify valuation 200.0000.
7. Request a two-unit transfer to another branch; a different user approves it.
   The browser picks, dispatches and receives the units, reaching `completed`.
8. Capture a destination physical count of one unit against two book units;
   request independent approval and post the -1 stocktake movement.
9. Request a +1 adjustment on the same lot, independently approve and post it.
10. Open Finance reports, select the source branch and dates, and verify the
    inventory and payable trial-balance figures against direct PostgreSQL reads.

Branch, product, bin, account and accounting-profile prerequisites use authorized
fixture APIs. The transaction, approval, receiving, settlement, transfer, count,
adjustment and report actions above use actual browser controls.
Settlement attachments explicitly state that they are disposable test evidence;
this verifies manual settlement recording, not an external bank transfer.

### Exact PostgreSQL results

```json
{"source_stock":"2.000","destination_stock":"2.000","invoice":"200.0000","outstanding":"0.0000","settlements":2,"transfer_state":"completed","receipts":1,"invoice_events":1,"settlement_events":2,"transfer_events":4,"unbalanced":0}
```

Combined posted ledger balances across both branches:

```json
{"ERP_grni":"0.0000","ERP_inventory":"200.0000","ERP_payable":"0.0000","ERP_supplier_settlement":"-200.0000","ERP_transfer_clearing":"0.0000","ERP_variance":"0.0000"}
```

Count and adjustment documents are both `posted`. Direct movement assertions
require exactly one `stocktake` of **-1.000** and exactly one `adjustment` of
**+1.000**. Both quantities and monetary balances are compared as exact PostgreSQL
numeric strings. No direct SQL changes simulate transaction success.

The restricted authenticated cashier receives **403** from Purchasing payables,
Warehouse stock and Finance journals APIs for these branches. A real authenticated
finance mutation with invalid CSRF also receives **403**.

### Defects and harness corrections

- Fixed a real Warehouse modal lifecycle bug: closing the native dialog while a
  pending operation prevented parent cleanup could leave a hidden mounted dialog.
  Close/Escape now remain unavailable while busy. A controlled browser regression
  defers the history response, verifies the busy state and Escape behavior, then
  releases it and verifies complete dialog removal.
- Isolated fixture Playwright output under `test-results/fixtures`. Its previous
  root cleanup deleted another run's trace artifacts. The final fixture regression
  left the authenticated screenshots intact.
- Long workflows now check the real session and renew step-up through the real
  endpoint before expiry, using a fresh current TOTP counter. Disposable credentials
  stay in the existing temporary fixture file and are never printed.
- Corrected harness selectors for capitalized tabs, scoped repeated form labels,
  UUIDs displayed as eight-character previews, and accessible dropdown names.
  Corrected payment expectations to the actual `settled` state and explicitly
  changed the Payables search from payment reference to invoice reference.

### Commands and results

| Command | Exit | Evidence classification |
|---|---:|---|
| `pnpm test:erp:authenticated` | 0 | One real authenticated cross-module browser test plus actual PostgreSQL assertions |
| `pnpm test --maxWorkers=1` | 0 | 97 tests, 16 files, including RFC 6238 regression for the extracted test TOTP generator |
| `pnpm lint` | 0 | Final source and test changes |
| `pnpm typecheck` | 0 | 12 Turbo tasks passed; final run reused valid cache |
| `pnpm build` | 0 | Eight Turbo tasks passed; final run reused valid cache |
| `pnpm test:browser:local` | 0 | 12 fixture browser tests; separately classified from authenticated acceptance |
| `pnpm exec playwright test tests/e2e/inventory.spec.ts --workers=1` | 0 | One controlled fixture browser regression for modal recovery, using installed Edge |
| `pnpm test:procurement:sql` | 0 | Embedded PostgreSQL regression suite |
| `pnpm test:inventory:sql` | 0 | Embedded PostgreSQL regression suite |
| `pnpm test:finance:sql` | 0 | Embedded PostgreSQL regression suite |

Full logs remain outside the repository in `%TEMP%`:
`retail-erp-controls.log`, `retail-erp-final-unit.log`, `retail-erp-release-lint.log`,
`retail-erp-release-typecheck.log`, `retail-erp-release-build.log`,
`retail-erp-final-fixture-browser.log`, `retail-erp-modal-regression.log`, and
`retail-erp-{procurement,inventory,finance}-sql.log`.
Earlier failed attempt logs are retained separately; they are not PASS evidence.

Success screenshots are under:

`test-results/auth-pos-66965c36-fb47-49ac-8319-ef25a0c0fdec/erp-workflow-real-purchasi-9cb7d-eceipt-and-finance-journals/`

- `posted-invoice.png`
- `warehouse-valuation.png`
- `warehouse-transfer.png`
- `finance-trial-balance.png`

Traces are retained on failure by the dedicated configuration; successful runs
retain screenshots and console/database evidence rather than a success trace.

### Files and cleanup

Changed files for this milestone:

- `package.json`
- `scripts/run-erp-auth-e2e.mjs`
- `scripts/native-onboarding-e2e.mjs`
- `scripts/lib/e2e-totp.mjs`
- `scripts/lib/playwright-auth-bridge.mjs`
- `apps/api/src/identity/native-provision.ts`
- `packages/ui/src/inventory/widgets.tsx`
- `packages/ui/src/inventory/workbench.tsx`
- `playwright.config.ts`
- `tests/e2e-auth/erp-workflow.spec.ts`
- `tests/e2e/inventory.spec.ts`
- `tests/unit/e2e-totp.test.ts`
- `docs/ADVANCED_BUSINESS_ACCEPTANCE.md`

No production endpoint or migration was added. Additional fixture permissions are
limited to the disposable native-test role. Production authorization is unchanged.

The successful run removed project `retail-p0-03a-32416` containers, volumes and
network. Follow-up Docker queries returned no owned resources. Its API process was
absent and frontend ports **34516, 34517, 34518** had no listeners. The existing
finally cleanup also removes temporary fixture/session files. Unrelated development
services were preserved.

There is no remaining blocker for this tested core lifecycle. The phase matrix
explicitly identifies broader browser edge cases that this slice does not certify.
This result does not certify production deployment or live bank/provider behavior.

## Staff and terminal online security acceptance — 2026-11-05

Status: VERIFIED COMPLETE for the tested core online lifecycle, not production or full-system certification.

Implemented terminal Details/Edit using the existing modal/API architecture. The new protected PATCH /api/v1/security/terminals/:id updates only terminal code; branch binding remains immutable. Controls show pairing/revocation state and last seen / Never connected, preserve input on conflicts, refresh saved records and confirm status changes. No database migration was added; the existing 14 migrations were used.

Verified defects fixed:

- Terminal listing returned HTTP 500 because it referenced a nonexistent trusted_devices.last_seen_at column. Last seen now comes from existing device-linked user sessions.
- Terminal registration did not refresh the list. It now reloads after success.
- Missing terminal metadata editing and ambiguous duplicate-code feedback were completed.
- Deactivation now rejects an open shift. POS shift opening and terminal state changes share the same terminal advisory lock, with active-state validation after locking.
- Revoking a paired credential also disables the terminal record. Reactivation and re-enrollment of the revoked identity are rejected; a replacement terminal is required.
- Device revocation locks sessions before terminal/audit side effects. A controlled overlapping PostgreSQL probe during real HTTP revocation proved the audit-chain lock remains available while revocation waits for the session lock.
- Browser tests now preserve legitimately rotated session storage between serial tests, pair in an explicitly empty browser context and compile workspace exports before starting authenticated HTTP sessions. Production authentication was not bypassed.
- Removed a stale native-runner console footer saying refund/report stages were unexecuted; those assertions execute and pass.

Real browser evidence (no API interception): two tests passed in 3.5 minutes. Staff create/edit/refresh, independently approved role/branch assignment and assignment revocation, and independently approved disable passed. Terminal register/details/edit/refresh, duplicate-code validation, pairing, last-seen, deactivate/reactivate, independently approved revocation and revoked-state persistence passed. Disabled cashier browser access redirects to login.

Supplemental real HTTP negatives: insufficient permissions 403, invalid CSRF 403, expired step-up 403, foreign organization record 404, foreign branch edit/enrollment 403, missing terminal 404, open-shift deactivation 409, revoked reactivation/re-enrollment 409, revoked terminal shift opening 404, revoked/disabled sessions and reused device credentials 401. Fresh MFA legitimately establishes recent step-up; the expiry test changes only disposable session step_up_at metadata. No financial rows were edited to satisfy assertions.

Direct PostgreSQL assertions confirmed the edited terminal state:

```json
{"code":"SECURITY02","active":false,"paired":true,"seen":true,"revoked":true}
```

Exactly one terminal edit, activation, deactivation and revocation audit event persisted. The disabled cashier had no live sessions; the revoked terminal had no shifts. Staff profile/status, assignment revocation and immutable audit events were checked. Markers: STAFF_POSTGRES_LIFECYCLE_PASS, TERMINAL_BRANCH_SCOPE_PASS, TERMINAL_REVOCATION_LOCK_ORDER_PASS and TERMINAL_SECURITY_POSTGRES_PASS.

| Executed command | Exit | Evidence |
|---|---:|---|
| pnpm test:staff-terminal:authenticated | 0 | 2/2 real authenticated Playwright tests; retail-terminal-lock-browser.log |
| pnpm typecheck | 0 | retail-terminal-lock-typecheck.log |
| pnpm lint | 0 | retail-terminal-lock-lint.log |
| pnpm build | 0 | retail-terminal-lock-build.log |
| pnpm test | 0 | 97/97 tests, 16 files; retail-staff-final-unit.log |
| pnpm test:security:disposable | 0 | Real disposable PostgreSQL/Redis security HTTP suite; retail-terminal-lock-security.log |
| pnpm test:native | 0 | Final clean rerun, sale/refund/shift/report PostgreSQL assertions; retail-staff-native-final-clean.log |
| pnpm test:pos:sql | 0 | Embedded PostgreSQL POS regression, distinct from native/browser; retail-staff-final-pos.log |
| pnpm test:browser:local | 0 | 12/12 fixture browser tests, distinct from real authenticated tests; retail-staff-final-browser.log |

Logs are outside the repository under the Windows temporary directory. Success screenshots are retained at:

- test-results/auth-pos-6bf0ceec-1165-4690-92e7-a82728c38e2f/security-lifecycle-real-te-ea866-nd-disabled-cashier-session/revoked-terminal.png
- test-results/auth-pos-6bf0ceec-1165-4690-92e7-a82728c38e2f/security-lifecycle-real-te-ea866-nd-disabled-cashier-session/disabled-cashier-login.png

Failure traces use the existing retain-on-failure configuration; no successful-run trace is claimed. Earlier failed attempts were fixed and rerun, rather than counted as passing.

Cleanup: browser project retail-p0-03a-13984 and final native project retail-p0-03a-30820 have no remaining labeled containers, volumes or networks. Browser API PID 26416 exited; owned ports 34084 and 35084–35086 stopped listening. Temporary fixture/session secrets were cleaned by finally handlers. Unrelated development services and user data were preserved.

Milestone source/test files: apps/api/src/identity/management.ts, apps/api/src/identity/controller.ts, apps/api/src/pos/checkout.service.ts, packages/api-client/src/identity.ts, packages/ui/src/identity/terminal-details.tsx, packages/ui/src/identity/setup.tsx, scripts/native-onboarding-e2e.mjs, scripts/run-staff-terminal-e2e.mjs, package.json, tests/e2e-auth/staff-workflow.spec.ts and tests/e2e-auth/security-lifecycle.spec.ts. This existing report is the only documentation updated for the milestone.

Remaining scope: exhaustive per-role/profile validation browser matrices, full keyboard/theme accessibility and genuine outage revocation behavior were not certified by this slice. Provider credentials, physical printer hardware and production deployment remain separate acceptance requirements. No external blocker prevented this online Staff/Terminal milestone.

## P0-03 Offline revocation, expiry and stock-conflict acceptance — 2026-11-06

Status: **VERIFIED COMPLETE for the defined local P0-03 acceptance scope**. All ten requested fault-injection scenarios passed with disposable PostgreSQL/Redis and the real API/edge daemon. Production readiness remains separately **NOT TESTED**.

### Implemented and verified

- Offline authorization envelopes are shape/signature/scope/time checked and report stable codes (`OFFLINE_ENVELOPE_INVALID`, `OFFLINE_SIGNATURE_INVALID`, `OFFLINE_AUTHORIZATION_EXPIRED`, `OFFLINE_NOT_YET_VALID`, `OFFLINE_SCOPE_MISMATCH`, `OFFLINE_CLOCK_ROLLBACK`). The SQLite journal persists a trusted wall-clock high-water mark across restart and fails closed on a material rollback.
- A sale accepted before authorization expiry remains durably queued after restart; an expired artifact cannot authorize a new sale. The integration policy allows synchronization of an already journaled sale only when the terminal remains trusted and server authorization accepts it; a revoked terminal is rejected.
- A second independently authenticated terminal/cashier is provisioned in the disposable fixture. With central stock 1, both terminals journal a cash sale while offline. On concurrent reconnect, exactly one sale/payment/deduction posts; the other receives HTTP 409 `INVENTORY_STOCK_UNAVAILABLE` and remains in SQLite `CONFLICT`. Central stock stays at zero and never becomes negative. Following an approved GRN replenishment, the same local transaction identity is explicitly resolved/retried; both sales then post exactly once and stock returns to zero.
- Terminal revocation invalidates the stale authenticated session (401), rejects reuse of the old device credential (401), rejects synchronization (401), retains the outbox conflict with payload hash and retry metadata, creates both device and terminal revocation audit events, and produces no central sale/payment/stock movement.
- The supervisor conflict UI was verified through real authenticated browser actions for review, void, retry and escalation. Reviewer decisions returned HTTP 201; cashier resolution returned 403; same-branch access returned 200, cross-branch access 403 and unknown-branch access 404. PostgreSQL conflict/event status and absence of unintended sale/payment/stock postings were asserted.
- Per-run disposable PostgreSQL/Redis containers, volumes and networks were removed by the successful runners' cleanup handlers.

### Acceptance matrix

| Gate | Status | Executed evidence / remaining work |
|---|---|---|
| Revoked terminal rejection and durable recovery state | VERIFIED COMPLETE for tested HTTP/API slice | Revocation E2E; sync 401, stale session 401, old credential 401; zero central postings; two audit events; SQLite `CONFLICT` retained |
| Authorization expiry and clock rollback | VERIFIED COMPLETE for local journal policy | `pnpm test:offline` 10/10; expired new sale rejected, pre-expiry sale survives expiry/reopen, persisted rollback rejected; E2E also asserts expiry error code |
| Two-terminal stock conflict | VERIFIED COMPLETE for tested integration slice | Real concurrent reconnect: one initial 201, one 409; one central sale/payment/deduction, stock zero; conflict recovered after approved GRN and both records posted exactly once |
| Supervisor conflict-resolution interface/workflow | VERIFIED COMPLETE for tested local browser/API scope | Real authenticated supervisor review/void/retry/escalate; branch isolation; PostgreSQL immutable decision/audit events; cashier denied |
| Crash/timeout/lost-ack/duplicate retry | VERIFIED COMPLETE for tested local integration scope | Daemon killed after central commit and restarted; same transaction replayed without duplicate posting; SQLite outbox reached `SYNCED` |
| Complete requested fault-injection matrix | VERIFIED COMPLETE for local acceptance scope | Tamper/hash mismatch, committed replay, commit rollback, lost ACK, Redis outage/recovery, concurrent supervisor decision, pending retry + revocation, auth expiry reconnect, daemon crash, and replenishment retry all ran |
| Production readiness | NOT TESTED | No production credentials, real terminals, external site/network, or production deployment was used |

### Commands and actual results

| Command | Exit | Result |
|---|---:|---|
| `pnpm test:offline` | 0 | 12 tests passed; expiry, persisted sale, rollback, deterministic transport-retry codes and journal behavior |
| `pnpm test:offline:e2e` | 0 | Real disposable PostgreSQL/Redis + NestJS API + separate edge daemons; all ten fault scenarios passed; see final run log in `%TEMP%` |
| `pnpm test:native` | 0 | 13-stage real API/database workflow; sale, refund, shifts, inventory, finance, audit and cleanup passed |
| `pnpm test:pos:sql` | 0 | Embedded PostgreSQL POS idempotency, refund and reconciliation suite |
| `pnpm test:inventory:sql` | 0 | Embedded PostgreSQL inventory/transfer/stock-control suite |
| `pnpm test:security:disposable` | 0 | Equivalent real HTTP/SQL security acceptance using disposable services; cleanup passed |
| `pnpm test:offline:conflicts:browser` | 0 | Real authenticated supervisor conflict UI; decisions, branch boundaries, audit and database states verified |
| `pnpm test` | 0 | 107 unit tests passed, including deterministic retry error handling and self-resolution denial |
| `pnpm test -- --maxWorkers=1` | 0 | Earlier serial regression: 106 tests passed before the deterministic retry-code test was added |
| `pnpm exec vitest run apps/api/src/sync/offline-journal.spec.ts` | 0 | 12 SQLite/offline journal tests passed |
| `pnpm test:browser:local` | 0 | 12 fixture browser tests passed; not counted as authenticated offline E2E |
| `pnpm typecheck` | 0 | 12 workspace tasks passed |
| `pnpm lint` | 0 | Passed |
| `pnpm build` | 0 | Passed |

Final regression exit codes and logs are saved to `%TEMP%\retail-p003-regression-results.json`, `%TEMP%\retail-p003-final-regression-results.json`, and adjacent `retail-p003-*.log` files. The latest successful fault E2E log is `%TEMP%\retail-p003-final-fault-injection-acceptance.log`. Successful runners removed their run-owned Docker resources: final offline E2E project `retail-offline-422053aa`, earlier regression offline E2E project `retail-offline-c18e145e`, native project `retail-p0-03a-19940`, security project `retail-security-1293aa12`, and authenticated conflict browser project `retail-p0-03a-20824`. A direct post-run query found no containers, volumes, or networks for the final E2E project. Older unrelated `retail-offline-*` projects were left untouched.

### Final P0-03 fault-injection details — 2026-11-06

| Scenario | Result | Direct evidence |
|---|---|---|
| Payload tampering / SHA-256 mismatch | PASS | SQLite outbox became `CONFLICT`, error `offline payload integrity mismatch`; altered bytes and original hash retained; no PostgreSQL sale/payment/deduction; stock unchanged |
| Replay of synchronized sale | PASS | Same payload returned the original sale identity; changed payload with same idempotency key returned 409; central sale/payment/deduction counts remained exactly 1 |
| PostgreSQL failure before commit | PASS | Injected deferred commit failure returned 500; sales/payments/deductions 0 for failed sale; stock unchanged |
| Lost acknowledgement after commit | PASS | One lost ACK; subsequent retry returned the same sale; exactly one sale/payment/deduction; journal `SYNCED` |
| Redis unavailable during synchronization | PASS | Readiness reported PostgreSQL true/Redis false; local outbox remained `PENDING` (`fetch failed`); no central postings during outage; after owned Redis/API recovery the same sale synchronized once |
| Concurrent supervisor decisions | PASS | Concurrent decision pair yielded one fulfilled and one rejected operation; expected resolution status and immutable events persisted; no duplicate sale/payment/stock posting |
| Terminal revoked while retry pending | PASS | Retry queued then device/terminal revoked; stale session and command returned 401; central sale/payment/deduction 0; stock 1; local conflict/hash retained; two revocation audit events |
| Authorization expiry during reconnect | PASS | New sale rejected with `OFFLINE_AUTHORIZATION_EXPIRED`; legitimate pre-expiry journaled sale synchronized once after reconnect while terminal/session stayed valid |
| Edge daemon crash during journal sync | PASS | Daemon terminated after central commit, restart recovered the in-flight row; one sale/payment/deduction; outbox `SYNCED` |
| Repeated retry after replenishment | PASS | Supervisor-authorized retry was idempotent; replenished sale posted once; competing sale resolved after replenishment; no negative stock |

The Redis test uses Docker Desktop's ephemeral host-port mapping. When stopping/starting Redis yielded a new mapped port, the harness updated only its disposable `REDIS_URL` and restarted its owned API process. The local business assertion is: no transaction is lost or posted while dependency access is unavailable, and a retry after service recovery posts exactly once. This does not assert hot reconnection of a production Redis client at a fixed production address.

Regression commands absent from `package.json` were not invoked under made-up names: `pnpm test:offline:conflicts`, `pnpm test:pos`, `pnpm test:inventory`, and `pnpm test:security`. Their registered real equivalents above were run (`test:offline:conflicts:browser`, `test:pos:sql`, `test:inventory:sql`, `test:security:disposable`).

### Files changed for P0-03

- `apps/api/src/sync/offline-security.ts`
- `apps/api/src/sync/offline-journal.ts`
- `apps/api/src/sync/offline-journal.spec.ts`
- `apps/api/src/identity/native-provision.ts`
- `apps/api/src/identity/store.ts` (sanitized pool-acquisition error telemetry)
- `scripts/offline-e2e.mjs`
- `scripts/branch-edge-daemon.ts`
- `scripts/lib/native-test-lifecycle.mjs`
- `infrastructure/compose.yaml` (PostgreSQL health start period)
- `docs/ADVANCED_BUSINESS_ACCEPTANCE.md`

Next executable milestone: production-specific rollout validation remains separate; before production, verify fixed-address Redis reconnect behavior, deploy reviewer/device trust provisioning and exercise real edge hardware/network interruption under the production runbook. Do not treat this local acceptance as release certification.

## P0-03 Supervisor conflict queue and resolution — 2026-11-06

Status: **PARTIALLY IMPLEMENTED**. The authenticated supervisor queue, review, retry-after-replenishment, void, escalation, and branch-isolation workflows now pass against disposable services. This is not a production certification; exhaustive production operations and every fault mode remain outside this acceptance slice.

### Implementation

- Added migration `202611060016_offline_conflicts`: durable conflict rows retain the original sale payload/hash and scope; append-only conflict decision events have an immutable database trigger. A separate trigger prevents changing original sale identity or payload fields.
- Added authenticated APIs:
  - `POST /api/v1/sync/offline/conflicts` — bound cashier reports a conflict; report/hash/scope are validated and repeated identical reports are idempotent.
  - `GET /api/v1/sync/offline/conflicts?branchId=…&status=…` and `GET /api/v1/sync/offline/conflicts/:saleId` — read permissions and branch scope.
  - `POST /api/v1/sync/offline/conflicts/:saleId/decision` — `REVIEW`, `RETRY`, `VOID`, or `ESCALATE`; server enforces branch RBAC, step-up, mandatory reason, and cashier/reviewer separation for resolution actions.
  - `GET /api/v1/sync/offline/conflicts/:saleId/command` and `POST /api/v1/sync/offline/conflicts/:saleId/acknowledge` — original bound edge worker receives a supervisor disposition; retry becomes resolved only after central sale commit.
- Added the Administration offline-conflict queue with branch/status filters, terminal/cashier/sale/time/error/attempt details, payload-integrity result, stock view, history, and review/retry/void/escalate actions with reasons.
- The central offline-sale transaction now locks any matching conflict row. A reported conflict cannot be reposted until its state is `RETRY_REQUESTED`; the sale payload must match the immutable original and the original terminal/cashier/branch. This lock is shared with VOID/RETRY decisions, so a VOID and a retry posting serialize. A duplicate already-committed idempotent request retains the original response.
- Edge ACK obligations are only sent after the sale is durably marked `SYNCED` in SQLite. A transient early ACK response cannot erase the obligation; a failed authorized retry is reopened as `OPEN` with a `RETRY_FAILED` event.

Files added or changed for this conflict milestone: `database/migrations/202611060016_offline_conflicts/migration.sql`, `apps/api/src/sync/offline-conflicts.ts`, `apps/api/src/sync/offline-conflicts.spec.ts`, `apps/api/src/sync/controller.ts`, `apps/api/src/sync/edge-worker.ts`, `apps/api/src/sync/offline-journal.ts`, `apps/api/src/sync/offline-journal.spec.ts`, `apps/api/src/pos/checkout.service.ts`, `apps/api/src/pos/controller.ts`, `packages/ui/src/sync/offline-conflicts.tsx`, `packages/ui/src/procurement/admin.tsx`, `tests/e2e-auth/offline-conflicts.spec.ts`, `scripts/native-onboarding-e2e.mjs`, `scripts/lib/e2e-auth-client.mjs`, `scripts/offline-e2e.mjs`, `scripts/run-offline-conflict-browser-e2e.mjs`, and `package.json`.

### Current-turn execution evidence

The successful offline E2E run applied all migrations, authenticated through real API MFA/CSRF flows, started two edge daemons with separate SQLite journals, and removed its owned PostgreSQL/Redis containers, volumes and network.

| Executed command | Exit | Evidence |
|---|---:|---|
| `pnpm test:offline:e2e` | 0 | Final run `%TEMP%/retail-p003-offline-e2e-expiry-policy-final.log`; revoked terminal, expiry, lost ACK, injected commit rollback, daemon restart, direct pre-approval replay 409/no effects, stock conflict, authorized retry, two-terminal race, concurrent reviewer decisions, authorization expiry during reconnect, revocation before retry, and revocation rejection all passed |
| `pnpm test:offline:conflicts:browser` | 0 | `%TEMP%/retail-p003-conflict-browser-final.log`; 1 real authenticated Playwright test; supervisor completed Review, Void, stock-verified Retry, and Escalate through UI (4 decision requests, all HTTP 201); cashier decision 403; branch-scoped cashier reads assigned branch 200, other same-org branch 403, unknown branch 404. PostgreSQL: VOIDED/3 events, RETRY_REQUESTED/2, ESCALATED/2; all three fixtures have zero sale, payment, or stock-deduction postings |
| `pnpm exec vitest run apps/api/src/sync/offline-conflicts.spec.ts` | 0 | `%TEMP%/retail-p003-conflict-auth-unit.log`; cashier with supervisor-level action grants is denied self-resolution |
| `pnpm test:offline` | 0 | `%TEMP%/retail-p003-final-offline.log`; 11/11 journal tests, including remote ACK deferral until local `SYNCED` |
| `pnpm test:native` | 0 | `%TEMP%/retail-p003-native-post-browser-changes.log`; rerun after test-runner/auth-client changes; all native workflow stages including POS sale/refund, shift reconciliation, finance and cleanup passed |
| `pnpm test:pos:sql` | 0 | `%TEMP%/retail-p003-reg-pos-sql.log`; embedded PostgreSQL financial/idempotency regression |
| `pnpm test:inventory:sql` | 0 | `%TEMP%/retail-p003-reg-inventory-sql.log`; embedded PostgreSQL ledger/transfer/stock regression |
| `pnpm test:security:disposable` | 0 | `%TEMP%/retail-p003-reg-security-disposable.log`; isolated PostgreSQL/Redis security acceptance and cleanup |
| `pnpm test:browser:local` | 0 | `%TEMP%/retail-p003-reg-browser-local.log`; 12 fixture browser tests; not counted as authenticated conflict E2E |
| `pnpm test` | 0 | Final rerun after browser fixture changes; 106 tests / 18 files |
| `pnpm test -- --maxWorkers=1` | 0 | `%TEMP%/retail-p003-final-unit-single-worker.log`; 106 tests / 18 files |
| `pnpm typecheck` | 0 | Final run after auth-client and branch fixture changes; 12 workspace tasks |
| `pnpm lint` | 0 | Final run after Playwright and runner changes |
| `pnpm build` | 0 | `%TEMP%/retail-p003-final-build.log`; 8 workspace tasks. Vite reported its existing POS bundle-size advisory (>500 kB), build succeeded |

The offline E2E's direct PostgreSQL rollback assertion observed HTTP 500 from an intentionally injected deferred constraint failure and verified zero sale, tender, or stock-deduction rows and unchanged stock. The stock race observed one synced sale and one conflict at stock zero. After authorized replenishment, retry retained the same sale identity and completed exactly once. Reviewer decision concurrency returned one fulfilled result and one controlled rejection; the final totals were two sales, two payments, two stock deductions, stock zero, and three conflict events. An authorization-expiry reconnect case journaled a sale before its signed authorization expired, rejected a new post-expiry sale with `OFFLINE_AUTHORIZATION_EXPIRED`, then synchronized the original exactly once (one sale/payment/deduction, stock `3.000` to `2.000`, shift expected cash `1000.0000`) after reconnect while its authenticated session and terminal remained valid. A second terminal was revoked after its stock conflict was recorded but before retry: supervisor RETRY returned 409, the conflict stayed OPEN, the local journal stayed CONFLICT, and PostgreSQL had zero sale/payment/deduction with unchanged zero stock. Revoked terminal sync was rejected (401), its SQLite conflict remained retained, and no central sale was created.

An initial offline rerun exposed a test payload missing its SQLite attempt count; the test was corrected to read the persisted outbox count. The next run exposed a timing assumption between local `SYNCED` and central retry-ACK completion; the test now waits for both, and the worker filters pending remote ACKs until local `SYNCED`. The expiry-reconnect case initially read the error code at the wrong JSON level; the assertion now checks `body.code`. The current full offline E2E then passed. The first unit run also caught an under-provisioned journal test fixture; the test was narrowed to verify ACK gating without invoking signed-artifact conflict resolution, and the 11-test suite passed.

Docker cleanup was rechecked after the final successful runs: project `retail-offline-7403bac7` and authenticated-browser project `retail-p0-03a-25700` each had **0 containers, 0 volumes and 0 networks** remaining. No unrelated projects were removed.

The latest conflict-browser rerun used disposable Compose project `retail-p0-03a-9648`; its log shows both containers, both project volumes, and its network removed. The first expanded run failed only because the test filled the decision reason before the selected conflict detail finished loading. The test now waits for the matching sale ID in the detail panel before entering the reason. The rerun passed in 19.5 seconds (one authenticated Playwright test).

### Remaining scope

- The browser test clicks Retry and verifies its stock gate, durable `RETRY_REQUESTED` state, audit event, and absence of a premature sale/payment/deduction. The bound edge worker performs actual reposting; exactly-once posting is verified separately by the offline PostgreSQL/SQLite E2E.
- Same-organization branch isolation is browser/API tested using a branch-scoped cashier. A separate foreign-organization branch is not part of this UI test; tenant ownership is checked by the list service and cross-organization behavior is covered by the existing native/security acceptance suites.
- Payload tampering is covered by local journal tamper rejection and server invalid-hash report rejection; arbitrary TLS-level packet mutation and every possible PostgreSQL fault point are not exhaustively explored.
- Offline authorization expiry currently prevents a new local sale; whether a previously journaled sale may synchronize after authorization expiry follows the existing trusted-terminal/server policy. Revocation still rejects it.
- Production deployment, physical terminals, live network partitions outside the deterministic harness, and production data have not been tested.

P0-03 remains **PARTIALLY IMPLEMENTED** because this acceptance does not exhaust every fault-injection point or verify production operations. The previously untested authenticated browser Retry/Escalate actions and branch-scoped cross-branch denial are now accepted. No production database or live data was used.
# Security key rotation follow-up: MFA now supports legacy `v1` reads, `v2.<keyId>` AES-256-GCM ciphertext, and resumable PostgreSQL re-encryption; audit rows store additive key IDs and verify historical keys without rewriting records; CSRF uses active/retained HMAC keys; offline Ed25519 envelope IDs remain bound and edge key IDs are immutable. See `docs/SECURITY_KEY_ROTATION_RUNBOOK.md`. Local acceptance passed; staging/production remain NO-GO.
