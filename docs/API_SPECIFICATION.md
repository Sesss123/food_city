# API specification (implemented surface)

The canonical generated OpenAPI document is `docs/openapi.json`; this index describes the versioned REST surface currently present in NestJS.

| Area | Routes (prefix `/api/v1`) | Authorization |
|---|---|---|
| Health | `GET /health/live`, `GET /health/ready` | public liveness; readiness is operationally protected by deployment network policy |
| Authentication | `/auth/csrf`, `/auth/login`, `/auth/mfa`, `/auth/refresh`, `/auth/logout`, `/auth/password/*`, `/auth/sessions` | CSRF, secure cookie session, rate limits, MFA/step-up where required |
| Identity | `/security/users`, `/security/roles`, `/security/permissions`, `/security/assignments`, `/security/devices`, `/security/terminals`, `/security/audit`, `/security/branches` | session plus granular security/staff/branch permissions and branch scope |
| POS | `/pos/terminals`, `/pos/products`, `/pos/lookup`, `/pos/shifts`, `/pos/quotes`, `/pos/checkout`, `/pos/payments`, `/pos/refunds`, `/pos/receipts`, `/pos/held` | terminal/branch assignment, shift state, idempotency and approval checks |
| Setup | `/pos/setup/products`, `/pos/setup/prices`, `/pos/setup/branches`, `/pos/setup/stock-receipts`, `/pos/setup/customers`, `/pos/setup/promotions` | setup permissions; stock uses controlled receiving rules |
| Inventory | `/inventory/receiving`, `/inventory/movements`, `/inventory/transfers`, `/inventory/stocktakes` | branch/warehouse scope and transactional ledger rules |
| Procurement | `/procurement/suppliers`, `/procurement/orders`, `/procurement/receipts`, `/procurement/invoices` | procurement approval and finance separation of duties |
| Finance | `/finance/branches`, `/finance/products`, `/finance/list/:kind`, `/finance/journals/:id`, `/finance/reports/:type`, command routes | session and current step-up for posting commands |
| Sync | `/sync/devices`, `/sync/events/batch`, `/sync/checkpoints`, `/sync/reconcile` | device identity, branch ownership, replay/sequence controls |

All request DTOs are validated server-side with Zod pipes. Money is represented as decimal strings/Prisma Decimal at persistence boundaries. Error responses include a stable error code and correlation ID; sensitive values are redacted from logs and audit metadata.
