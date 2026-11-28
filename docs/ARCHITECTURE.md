# Domain boundaries and operational design

Current checkout phase: Identity is implemented; the SQL-owned retail schema now supplies Catalog/Pricing/Promotions, POS/Payments state, Inventory movements, and customer/loyalty services under apps/api/src/pos. Public Prisma foundation contracts remain unchanged. Sale orchestration atomically writes retail ledgers, the identity approval/audit chain and public outbox. The table below records original foundation scope; see POS_API.md and IMPLEMENTATION_STATUS.md for current acceptance.


| Domain | Owns | Foundation status |
| --- | --- | --- |
| Identity | users, roles, permissions, sessions | Schema, deny-by-default authorization |
| Organization | tenants, branches, terminals | Schema and tenant constraints |
| Audit | append-only activity | Transactional writer and schema |
| Synchronization | outbox, inbox, idempotency | Persistence only |
| Catalog | SKU identity, units, barcodes, tax classification | Future phase |
| Pricing | effective-dated branch prices | Future phase |
| POS | sales, returns, till sessions | Future phase |
| Payments | tender lifecycle, reconciliation | Disabled |
| Inventory | immutable movements and balances | Future phase |
| Procurement | purchase orders and suppliers | Future phase |
| Warehouse | receipts, transfers, picking | App shell only |
| Finance | balanced journals and periods | Future phase |
| Loyalty | membership and points ledger | Future phase |
| Promotions | deterministic discount evaluation | Future phase |
| Reporting | read models and exports | Future phase |
| Integrations | provider/device adapters | Disabled |

Each domain will expose typed application services through Nest modules and use its own repositories. Cross-domain state changes use application orchestration, database transactions and outbox messages. Future commands must validate DTOs, authorize tenant/branch scope, enforce idempotency keys and write an audit event atomically. Avoid creating empty modules that imply implemented functionality.

Branch offline operation needs a local PostgreSQL service, durable IndexedDB command journal, terminal identities, signed price/catalog versions, conflict rules and reconciliation. It is not enabled by this foundation: offline sales must never appear accepted until durable storage, receipt numbering and tender behavior are implemented and tested.

100,000 sales/day is a design target, not a measured capacity. It averages about 1.16 sales/second and says little about peak concurrency or SKU line volume. Establish realistic peak traffic, 200-terminal concurrency, basket-size distributions, stock hot spots, offline replay and p95/p99 budgets before sizing pools or scaling workers. The included k6 readiness test is a service smoke test, not a sales benchmark.

Telemetry is opt-in through OTLP. HTTP and PostgreSQL automatic instrumentation are disabled to avoid recording URLs, tokens or SQL parameters; add explicit reviewed spans to domain operations. Prometheus counters/histograms use bounded route labels. The metrics API requires `operations.metrics.read`. Grafana dashboards and collector deployment are future operational work.

## Inventory authority

The SQL-owned inventory domain supplies lot/bin positions through immutable movements and guarded trigger projections. Receiving, transfer, count, adjustment and replenishment services own document state; authorization and audit/outbox commit with the same transaction. POS financial commits call InventoryLedger, preserving original lot allocation and return bounds. Date-aware availability excludes held/reserved/transit/expired and required-undated layers. Shared InventoryWorkbench runs in admin and warehouse against typed actual HTTP contracts. See INVENTORY_OPERATIONS.md for cutover and runtime-role ownership boundaries.

## Procurement and AP boundary

ProcurementBase centralizes scoped identity, actor-bound command transactions, immutable document events, payload-hashed audit and outbox. Suppliers owns master/version and append-only price agreements; PurchasingDocuments owns frozen parent allocations, approval policy snapshots, revisions and delivery-GRN commitments; PurchasingAccounting owns exact three-way evidence, original-lot returns, AP entries and externally evidenced settlement; PurchasingQueries provides bounded scoped reads/reports/notifications. DocumentStorage is implemented by the transactional PostgreSQL provider. InventoryLedger remains the only stock balance writer. No external bank/GL integration is falsely acknowledged.
