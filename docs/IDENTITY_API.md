# Identity API and operator setup

All REST routes are under `/api/v1`. Generated OpenAPI is [openapi.json](openapi.json); development Swagger is `/api/docs`. Existing `/identity/me` remains an alias for the authenticated principal. Identity SQL lives in the `identity` schema; existing public user/role/permission contracts are retained. Public `UserRole` and bearer `Session` are legacy and no longer grant authority.

## First installation

1. Install dependencies, generate Prisma and create local infrastructure following README. Run `node scripts/setup-security-env.mjs` once to append independent random local keys without printing or replacing them.
2. Configure `.env` PostgreSQL/Redis connections. Run `node scripts/load-env.mjs node scripts/probe-services.mjs`, `node scripts/load-env.mjs pnpm db:generate`, and `node scripts/load-env.mjs pnpm db:migrate`.
3. Through secure shell input or an approved secret-injection tool, provide `BOOTSTRAP_ORG_CODE`, `BOOTSTRAP_ORG_NAME`, `BOOTSTRAP_OWNER_EMAIL`, `BOOTSTRAP_OWNER_PASSWORD`, `BOOTSTRAP_SECOND_OWNER_EMAIL`, and `BOOTSTRAP_SECOND_OWNER_PASSWORD`. The owners must be distinct; passwords must be 15–128 characters. There are no defaults. Do not commit these values or place passwords on command lines.
4. Run `node scripts/load-env.mjs pnpm security:bootstrap`. Provisioning is transactional and refuses an organization that already has credentials. It creates the thirteen required reference roles, explicit permission vocabulary and fail-closed approval policies. It creates no sales, branches, inventory or other business fixtures.
5. Run `pnpm build`, then `node scripts/load-env.mjs pnpm --filter @retail/api start` and the frontend dev commands. Each owner signs in and enrolls a TOTP authenticator before administration. Save the ten recovery codes in secure custody; they are shown only when issued.

PostgreSQL 15+ is required for null-safe assignment uniqueness; the supplied Compose uses PostgreSQL 18. Normalized email uniqueness can intentionally reject a legacy database containing case-insensitive duplicate addresses. Resolve such conflicts explicitly before migration; never silently merge accounts. Identity migrations are forward-only once credential/audit data exists. The old empty-foundation rollback is not valid after identity migration.

Use a separate migration owner and non-owner runtime role. [identity-runtime-grants.sql](../infrastructure/identity-runtime-grants.sql) grants only the needed table operations and explicitly denies audit updates/deletes/truncation. Bootstrap and reference-role maintenance run as the migration/provisioning identity, not the runtime role. Runtime pools use up to ten identity connections plus the foundation pool; size limits across API replicas.

## Browser authentication contract
Pending MFA setup expires after `MFA_ENROLLMENT_SECONDS` (default 600, permitted 60–900). Start/confirm enrollment are each limited to five attempts per account per five minutes. The enrollment response includes `secret`, `uri` and `expiresAt`; the UI clears the secret at expiry and offers restart. Enrollment, confirmation and recovery-code regeneration recheck live session state inside their transaction; regeneration also rechecks persisted recent MFA step-up.


Before every unsafe request, fetch `GET /auth/csrf` with cookies. Send its `csrfToken` in `X-CSRF-Token`, the exact permitted browser Origin and the HttpOnly cookies automatically. Neither access nor refresh tokens are returned as JSON. CORS permits only configured origins with credentials; there is no wildcard. Production cookies require same-site HTTPS topology. Do not use bearer tokens from localStorage.

| Route | Contract and enforcement |
| --- | --- |
| `GET /auth/csrf` | Public, uncached signed token paired with an HttpOnly cookie |
| `POST /auth/login` | Strict organization/email/password/optional branch/device-name input; returns `authenticated`, `mfaRequired`, or authorized branch selection; never accepts roles or a session ID |
| `POST /auth/mfa/challenge` | Consumes the five-minute challenge cookie and a TOTP/recovery code; maximum attempts are persisted |
| `POST /auth/refresh` | CSRF-protected rotation with replay-family revocation; absolute/idle expiry and active device/user checks |
| `POST /auth/logout` | Revokes the refresh-bound session and clears authentication cookies; idempotent when no session remains |
| `GET /auth/me` | Current organization/branch context, effective/global permission sets, MFA status, absolute deadline and recent step-up timestamp |
| `POST /auth/step-up` | Current password and enrolled TOTP/recovery code; rotates cookies after successful verification |
| `POST /auth/mfa/enroll` | Current password; never overwrites an enabled factor; returns a manual setup secret and standard `otpauth://` URI |
| `POST /auth/mfa/confirm` | Confirms enrollment, consumes the TOTP time step, issues recovery codes and rotates cookies |
| `POST /auth/mfa/recovery-codes` | Recent MFA step-up; invalidates old recovery codes and returns new ones once |
| `GET /auth/sessions`, `POST /auth/sessions/:id/revoke` | Current user's sessions only; organization and user predicates prevent IDOR |
| `POST /auth/forgot-password` | Requires configured reset mail queue; generic 202 acknowledges a queued recovery request, not delivery or account existence |
| `POST /auth/reset-password` | Hashed, expiring, one-use reset token plus retained MFA; revokes sessions, challenges and browser devices |
| `POST /auth/pair-device` | Consumes a fifteen-minute transfer credential once and replaces it with a fresh HttpOnly device credential; does not grant human permissions |
| `GET /auth/offline-policy` | Explicitly denies offline authentication and privileged access |

Password-reset delivery requires `ENABLE_PASSWORD_RESET_EMAIL=true`, `SMTP_HOST`, `MAIL_FROM` and matching SMTP settings. Production requires TLS with certificate verification. The `identity-email` BullMQ worker retries actual SMTP delivery; encrypted payloads expire after fifteen minutes. No reset token is returned by an API or logged. Monitor failed jobs. Recovery links put the token in a fragment, and the UI removes the fragment from the address bar immediately.

## Administration and approvals

All listed operations are authenticated and server-authorized. User/role/policy administration additionally requires organization-wide authority; branch grants cannot elevate themselves. User creation assigns no role. Privileged permissions require MFA, and write routes require recent step-up. A custom role can contain only the creator's own organization-wide permissions.

- Users: `GET /security/users`, `POST /security/users`, `POST /security/users/:id/disable`.
- Roles: `GET /security/roles`, `GET /security/permissions`, `POST /security/roles`, `POST /security/users/:id/roles`, `POST /security/assignments/:id/revoke`. Built-in role permission sets are not mutable over HTTP. Create a custom role, approve its assignment, and revoke the prior assignment instead.
- Devices: `GET /security/devices`, `POST /security/devices`, `POST /security/devices/:id/revoke`, `POST /security/devices/:id/self-revoke` for one's own browser devices. Registration requires an active matching branch/terminal. `GET /security/terminals` and `POST /security/terminals` provide terminal registration; branch creation belongs to Organization.
- Approvals: `POST /security/approvals`, `GET /security/approvals`, `POST /security/approvals/:id/decision`.
- Policies: `GET /security/policies`, `POST /security/policies`; updates themselves require a different approver. Security thresholds cannot be reduced below mandatory approval.
- Audit: `GET /security/audit` with bounded pagination and branch scope; `GET /security/audit/verify` requires global audit verification authority and step-up.

To perform a high-risk change, request approval with the exact action, target and operation parameters. A different currently authorized supervisor approves it. The original requester then supplies `approvalId` to the actual mutation. The approval is bound to organization, branch, requesting session, target, operation payload and exact amount, expires after the configured 30–600 seconds, and is consumed atomically with the change and audit record. Failed transactions do not consume approval. At least two active owners are retained.

Monetary policy codes cover refunds, voids, overrides, inventory adjustment, purchase approval, warehouse transfer approval and finance posting. They use decimal(19,4) and exact fixed-point comparisons. Their retail domain services are not implemented here: future handlers must determine authoritative amounts from server data and call `Approvals.consume` inside their transaction. There are no simulated successful retail endpoints.

## Tests

`pnpm test` covers cryptography, validation, CSRF, scope, session-policy boundaries and approval bypasses. `pnpm test:browser:local` uses an already installed Edge/Chrome channel if bundled Chromium is unavailable; CI uses installed Playwright Chromium.

For native integration, set `SECURITY_TEST_DATABASE_URL` to a **disposable** database whose name contains `security_test`, and `SECURITY_TEST_REDIS_URL` to a dedicated Redis test connection. Build first, then run `node scripts/load-env.mjs pnpm test:security:integration`. The suite applies real migrations, starts the built API, exercises authentication/RBAC/security boundaries and retains fixtures only in that disposable database. It refuses other database names. Never point test fixtures at production.

`node tests/integration/sql-smoke.mjs` is an additional SQL/audit diagnostic using the embedded PostgreSQL dev engine bundled in the pinned development dependency graph. It is not native PostgreSQL, TLS, concurrency or load acceptance. Native service checks remain required.

Reviewers see the server-resolved safe operation payload. Approval requires authority for the specific operation and branch as well as generic approval permission; POS supervisors cannot approve role administration or finance posting. Authority is checked again at consumption.
