# Production Readiness Acceptance Matrix

Last updated: 2026-11-06. Scope: repository and disposable local services only. No production endpoint, credential, database, or infrastructure was accessed.

| Requirement | Status | Evidence / limit |
|---|---|---|
| Stable Redis endpoint outage/recovery | PASS (disposable) | Production runner and `pnpm test:offline:e2e` both recovered at the same mapped endpoint without API restart. |
| PostgreSQL outage/pool recovery | PASS (disposable) | Production readiness runner: readiness and authenticated branch query recovered without API restart. |
| Production-mode auth/MFA/step-up/CSRF/RBAC | PASS (disposable API) | Real login+MFA 200, expired step-up 403, invalid CSRF 403, step-up then branch mutation 201, anonymous protected endpoint 401. HTTP loopback transport; HTTPS ingress not tested. |
| Tenant/branch isolation and security audit | PASS (disposable) | Company B session did not list Company A private branch; database contained two organizations, one Company A branch, and audit records. |
| PostgreSQL backup/isolated restore | PASS (local independent-container drill) | 120 tables and core organization/user/role/audit counts matched after restoring to a distinct disposable PostgreSQL container; local restore took 15.087s including container startup. |
| SQLite journal recovery | PASS (local P0-03 scope) | Offline E2E: outbox persisted through Redis outage, lost ACK and daemon crash; journal eventually SYNCED or retained as CONFLICT by scenario. Production device storage/backup remains unverified. |
| Rollback procedure between two application versions | NOT TESTED | Policy/runbook is documented, but there are no built, digest-pinned release images or staging host to deploy and roll back. |
| Staging deployment template and fail-closed preflight | PASS (repository preparation only) | `infrastructure/staging.compose.yaml`, nginx TLS template, API `*_FILE` secret support and preflight are implemented and structurally tested; nothing was deployed. |
| Actual staging deployment and release-image publication | BLOCKED | No staging host/provider, OCI registry/image digests, DNS, secret manager, or operator-provided environment exists in this workspace. |
| Staging Compose model | PASS (render-only) | `pnpm test:staging:compose` validates YAML/interpolation/secrets with temporary placeholder files and starts no services. |
| Staging secret/certificate/image preflight | PASS (synthetic) | Nine automated assertions reject non-private binds, insecure origins/transport, non-digest images, mismatched keys, invalid cert names, and inline secret values. Does not perform a live TLS handshake. |
| Secret rotation readiness | PASS (repository implementation/local disposable acceptance) | MFA v1-to-v2 re-encryption, audit key IDs/transitions, CSRF overlap, and offline Ed25519 key-ID overlap are implemented and locally tested. Secret-manager permissions, staging fleet rotation, deployed edge overlap, and hosted rollback remain unverified; rollout stays NO-GO. See `docs/SECURITY_KEY_ROTATION_RUNBOOK.md`. |
| POS/Admin/Inventory authenticated browser acceptance | PASS (disposable browser) | `UI_AUDIT=1 FINANCIAL_ADVANCED=1 node scripts/run-pos-auth-e2e.mjs`: 7 authenticated Playwright tests passed; POS cash/refund/tax/discount/variance, Admin screens, Warehouse navigation; 1366px/390px checks reported no horizontal overflow and zero page errors. `pnpm test:erp:authenticated`: 1 authenticated procurement/warehouse/finance browser workflow passed. |
| Staff/terminal controls and revocation | PASS (disposable browser) | `pnpm test:staff-terminal:authenticated`: staff lifecycle and terminal/security lifecycle Playwright suites passed; disabled user and revoked terminal access rejected. |
| Load/recovery and concurrent financial consistency | PASS (limited disposable probe) | 100 readiness requests at worker concurrency 10, 0 failures; per-request p95 159ms before and 395ms after dependency recovery. Offline E2E verified concurrent terminals, stock conflict and exactly-once financial/inventory effects. Not production capacity certification. |
| TLS ingress/provider failover/secrets/alerts | BLOCKED | Requires target cloud/network, secret manager, monitoring, and provider configuration; none were accessed. |
| Hosted CI execution | NOT TESTED | Staging preflight and Compose render checks were added to `.github/workflows/ci.yml`; no hosted GitHub Actions run was available in this task. |
| RPO/RTO | BLOCKED | Draft values in `BACKUP_DISASTER_RECOVERY.md` require business/provider approval; local tiny restore time is not a production measure. |
| Card/QR provider and physical POS hardware | NOT TESTED | Requires real supported sandbox credentials/hardware; no success is inferred. |

## Actual execution record

| Command | Exit code | Result |
|---|---:|---|
| `pnpm test:production-readiness:disposable` | 0 | PASS. Redis and PostgreSQL outages recovered at stable mapped ports without restarting the same API PID; authenticated branch query succeeded after recovery. Controlled probe: 100 readiness requests at concurrency 10, 0 failures, 159ms baseline p95 and 395ms after recovery. |
| `pnpm test:backup-restore:disposable` | 0 | PASS. Custom archive 450,398 bytes; dump 1,244ms; restore 13,762ms including start of a separate PostgreSQL container; source/restored counts and representative organization/branch/user/role-grant/audit-chain SHA-256 matched (2 users, 13 roles, 2 identity audit records, 120 tables); owned container and Compose project cleaned. Not a managed-provider RPO/RTO test. |
| `pnpm test:offline:e2e` | 0 | PASS. Stable Redis host mapping assertion and same API PID; Redis outage/recovery; lost ACK; payload tamper; DB transaction rollback; edge crash/restart; exactly-once sale/payment/stock; insufficient-stock conflict and supervisor resolution; expiry policy; terminal revocation. |
| `pnpm db:validate` | 0 | PASS. Prisma schema valid. |
| `pnpm typecheck` | 0 | PASS. 12 workspace tasks successful. |
| `pnpm lint` | 0 | PASS. |
| `pnpm build` | 0 | PASS. 8 workspace tasks successful. |
| `pnpm test -- --maxWorkers=1` | 0 | PASS. 18 test files, 107 tests. |
| `pnpm test:native` | 0 | PASS. 13-stage native onboarding/business acceptance. |
| `pnpm test:security:disposable` | 0 | PASS. Disposable security acceptance. |
| `pnpm test:pos:sql` | 0 | PASS. Embedded PostgreSQL POS financial acceptance. |
| `pnpm test:inventory:sql` | 0 | PASS. Embedded PostgreSQL inventory ledger acceptance. |
| `node scripts/run-pos-auth-e2e.mjs` | 0 | PASS. Authenticated POS smoke: 1 passed; gated additional workflows were skipped in this smoke invocation. |
| `UI_AUDIT=1 FINANCIAL_ADVANCED=1 node scripts/run-pos-auth-e2e.mjs` | 0 | PASS. 7 real authenticated Playwright tests and direct PostgreSQL financial/ledger assertions. |
| `pnpm test:erp:authenticated` | 0 | PASS. 1 authenticated browser workflow and PostgreSQL procurement/warehouse/finance assertions. |
| `pnpm test:staff-terminal:authenticated` | 0 | PASS. Staff and terminal/security Playwright lifecycle suites. |
| `pnpm test:staging:preflight` | 0 | PASS. Nine synthetic certificate/key and file-secret assertions cover production/MFA, private-only binds, TLS/SAN/key matching, database TLS policy, Redis TLS, immutable image references, origin allowlist, and Ed25519 pair. Temporary files removed. |
| `pnpm test:staging:compose` | 0 | PASS. Compose model rendered using placeholder secret files only; no containers started. |
| `pnpm staging:preflight` | 1 | BLOCKED as expected: no staging environment supplied (`Invalid STAGING_ADMIN_HOST` after production-mode flags were set). No secret or endpoint was accessed. |
| `pnpm build` after staging changes | 0 | PASS. 8 workspace build tasks; bundler emitted the existing >500kB chunk advisory for the Warehouse app. |
| `pnpm test:staging:preflight` (final) | 0 | PASS. Nine checks including file-backed secret enforcement, private bind addresses, certificate SAN/expiry/key match, and rotation-sensitive prerequisites. |
| `pnpm test:staging:compose` (final) | 0 | PASS. Docker Compose rendered with generated placeholder paths only; no services launched. |
| `pnpm test -- --maxWorkers=1` (final) | 0 | PASS. 19 files, 110 tests. |
| `pnpm test:offline:e2e` (final) | 0 | PASS. Disposable offline outage/revocation/conflict/recovery acceptance; owned Compose resources removed. |

Disposable service cleanup printed `PRODUCTION_READINESS_DOCKER_CLEANUP_PASS` and `BACKUP_RESTORE_DOCKER_CLEANUP_PASS`. The measured times are not production RPO/RTO.

## Recommendation

**NO-GO for rollout today.** Local disposable readiness passed, but target HTTPS ingress, managed secrets/rotation, provider failover/PITR, encrypted backup retention, production monitoring/alert routing, production RPO/RTO approval, versioned rollback drill, and owner sign-off remain unverified or externally blocked. Reconsider a future controlled rollout only after those gates have evidence; this report is not production deployment authorization.
