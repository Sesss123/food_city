# Food City retail platform foundation

An engineering foundation for a Sri Lankan supermarket modular monolith. This phase implements infrastructure and application shells, not checkout, stock accounting, payment processing or an operational ERP. No throughput or compliance claim is made.

**Identity phase:** authentication, MFA, scoped RBAC, approvals, devices and audit are implemented. See [identity setup/API](docs/IDENTITY_API.md), [threat model](docs/IDENTITY_THREAT_MODEL.md) and [current verification](docs/IDENTITY_VERIFICATION.md). Native PostgreSQL service acceptance remains a required gate.

## Requirements

Node 24 LTS (24.15 or newer recommended), pnpm 11.25.0 and Docker Compose v2 with its daemon running. Use the committed lockfile. PostgreSQL 18 and Redis 8 run locally on loopback interfaces. Node 26 is the current verification host; deployment targets Node 24 LTS.

## Start locally

```powershell
pnpm install --frozen-lockfile
node scripts/setup-env.mjs
node scripts/setup-security-env.mjs
docker compose --env-file .env -f infrastructure/compose.yaml up -d --wait
# Load local configuration into this PowerShell process without printing credentials:
Get-Content .env | ForEach-Object { if ($_ -match '^([A-Z_]+)=(.*)$') { [Environment]::SetEnvironmentVariable($matches[1], $matches[2], 'Process') } }
pnpm db:generate
pnpm db:validate
pnpm db:migrate
pnpm dev
```

POS: http://localhost:5173, admin: http://localhost:5174, warehouse: http://localhost:5175. API: http://localhost:3000/api/v1/health/live and `/api/v1/health/ready`. Development Swagger: `/api/docs`. Readiness returns 503 on dependency failure; startup requires both dependencies. No seed creates an administrator or password.

On Linux/macOS load the generated environment with `set -a; . ./.env; set +a`. To stop local infrastructure, use `docker compose --env-file .env -f infrastructure/compose.yaml stop`; preserve volumes. Never use local credentials in production.

## Checks

```text
pnpm db:generate
pnpm db:validate
pnpm db:migrate
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm openapi
pnpm exec playwright install chromium
pnpm test:e2e
pnpm audit --prod --audit-level high
```

`db:migrate` requires a clean or previously migrated database. Schema SQL is committed under `database/migrations`; `database/rollback.sql` is only for an empty initial installation. Generated clients and build output are not committed. OpenAPI is generated without listening or connecting to infrastructure. The client validates readiness responses at runtime; its contract tests exercise non-200 responses.

See [status](docs/IMPLEMENTATION_STATUS.md), [decisions](docs/DECISIONS.md), [security](docs/SECURITY.md) and [architecture](docs/ARCHITECTURE.md).

## RetailCore checkout

The POS app now uses the actual catalog, prices, stock, shift and sales APIs. Follow [checkout setup and contracts](docs/POS_API.md), [hardware/payment boundaries](docs/HARDWARE_AND_PAYMENTS.md) and [verification](docs/POS_VERIFICATION.md). No production products or sales are seeded. After migration and explicit branch/terminal/catalog configuration, run `node scripts/load-env.mjs pnpm dev`, sign in on port 5173, select a till and open a float. Card/QR, unpaired drivers and offline settlement are explicitly unavailable.

## Inventory and warehouse

Admin (5174) and Warehouse (5175) now show the shared inventory workbench after authenticated access. Follow [inventory API](docs/INVENTORY_API.md), [deployment/cutover and operating controls](docs/INVENTORY_OPERATIONS.md), and [verification results](docs/INVENTORY_VERIFICATION.md). Stop old writers before applying migration 004; receiving now requires a separately approved GRN. Configure actual products, conversions, picking policies, bins and reorder thresholds explicitly.

Run `pnpm build`, `pnpm test:inventory:sql`, `pnpm test:inventory:cutover`, and `pnpm test:inventory:privileges` for embedded diagnostics. For native parallel PostgreSQL tests, set a disposable `INVENTORY_TEST_DATABASE_URL` whose database name contains `inventory_test`, then run `node scripts/load-env.mjs pnpm test:inventory:native`. Never point fixture suites at production.

## Procurement and supplier payables

Open Admin on port 5174 after authenticated setup. Configure actual suppliers/catalog agreements and an explicit branch approval policy, then use requisitions, PO approvals, linked GRN delivery/receiving, invoice matching, payable posting, returns/credits and evidence-based settlement. Read [workflow/API](docs/PROCUREMENT_API.md), [deployment and security controls](docs/PROCUREMENT_OPERATIONS.md), and [command results](docs/PROCUREMENT_VERIFICATION.md). Apply migration 005 and the procurement runtime grants.

After building, run `pnpm test:procurement:sql` for actual embedded service integration. Set a disposable `PROCUREMENT_TEST_DATABASE_URL` with procurement_test and inventory_test in its name, then run `node scripts/load-env.mjs pnpm test:procurement:native` for native pool-backed fixtures. No seed creates suppliers/invoices/payments. External banking and Unicode PDF font support are explicit integration gates.
