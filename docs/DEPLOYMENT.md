# Local deployment and verification

1. Install Node.js and enable pnpm (`corepack enable`, or add the repository’s fallback pnpm directory to PowerShell `PATH`).
2. Copy `.env.example` to `.env`; generate local secrets with `node scripts/setup-env.mjs` and `node scripts/setup-security-env.mjs`. Never commit `.env`.
3. Start infrastructure: `docker compose --env-file .env -f infrastructure/compose.yaml up -d postgres redis`.
4. Apply schema: `node scripts/load-env.mjs pnpm db:migrate`.
5. Generate Prisma client: `node scripts/load-env.mjs pnpm db:generate`.
6. Provision explicit local owners: `node scripts/load-env.mjs pnpm security:bootstrap`.
7. Start API: `pnpm --filter @retail/api dev` (the current local default is port 3100).
8. Start POS/admin/warehouse separately or with `pnpm dev`; if a Vite port is already occupied, reuse the existing process instead of starting a duplicate.
9. Verify `GET http://localhost:3100/api/v1/health/live` and `/ready`.

Production requires managed PostgreSQL/Redis, TLS termination, rotated secrets, a real email provider, device certificate lifecycle, payment-provider sandbox validation, backup/restore rehearsal, observability exporters and a reviewed migration/rollback plan. The local compose stack is not a production deployment.

## Branch-edge client mTLS

The optional branch-edge mTLS listener is enabled only when all four `BRANCH_SYNC_MTLS_PORT`, `BRANCH_SYNC_MTLS_KEY`, `BRANCH_SYNC_MTLS_CERT`, and `BRANCH_SYNC_CLIENT_CA` values are configured. Keep the server private key and CA bundle in the deployment secret manager; never put private keys in source control, logs, or the browser. Issue a distinct short-lived `clientAuth` certificate per edge device from the configured client CA, then enroll its PEM through `POST /api/v1/sync/client-certificates` as an authorized device administrator with MFA/step-up. The API stores serial, fingerprint, branch scope, and validity metadata, not the private key.

Rotate using `POST /api/v1/sync/client-certificates/:id/rotate` with the replacement certificate. Rotation replaces the active certificate atomically, so the prior certificate is denied on its next request. Revoke using `POST /api/v1/sync/client-certificates/:id/revoke`; use a reason and retain the immutable certificate-event and audit history. `GET /api/v1/sync/client-certificates/:id` returns the branch-scoped lifecycle history. The edge must refresh via `GET /api/v1/sync/mtls/status` before sending data to `POST /api/v1/sync/mtls/events`; both mTLS routes require a currently valid, CA-trusted, enrolled certificate and an active branch. Provision and rotate reviewer user access separately through the existing identity/MFA and platform-reviewer configuration; a device certificate does not grant a human reviewer role.

Run the disposable lifecycle acceptance with `pnpm test:sync:client-certificates`. It creates a temporary CA/server/device certificate set, exercises unknown-CA and expired certificate rejection, enrollment, refresh, duplicate enrollment, rotation and revocation against disposable PostgreSQL/Redis, and removes its owned services and temporary key material on exit. Hosted CI runs this as a required step; a local pass does not represent a hosted GitHub Actions run.
