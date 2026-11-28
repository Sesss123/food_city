# RetailCore checkout: setup and API

For local Swagger requests from the API origin, explicitly add that exact local API origin to `CORS_ORIGINS` and restart the API; the default allowlist contains only the three frontend origins. Obtain `/auth/csrf` first and enter its token in the documented `X-CSRF-Token` header. Production must use its reviewed HTTPS origin topology.

The POS app uses the actual versioned Nest API and the SQL-owned `retail` schema. There is no production catalog fixture, browser-authoritative price or simulated payment approval. Start with the identity/operator setup in [IDENTITY_API.md](IDENTITY_API.md), then apply migration `202610290003_checkout` using `node scripts/load-env.mjs pnpm db:migrate`.

Use the authenticated Swagger UI at `/api/docs` for configuration. Unsafe requests require the existing exact trusted Origin, cookies and CSRF header. Configuration requires global `settings.manage` and recent MFA step-up; stock receipts require scoped `inventory.adjust` and step-up. Provision real data explicitly:

1. `POST /api/v1/pos/setup/branches` with `code`, `name`; branch timezone defaults to Asia/Colombo. Register terminals through existing `POST /security/terminals` and assign branch cashier roles through approved identity administration.
2. `POST /pos/setup/products`: `sku`, `name`, `unit` (`each` or `kg`), optional PLU and barcode array.
3. `POST /pos/setup/prices`: branch/product IDs, decimal-string `price`, explicit `taxBps`, and `taxInclusive`. No Sri Lankan tax rate or legal treatment is inferred. Obtain tax/accounting review before deployment.
4. `POST /pos/setup/stock-receipts`: branch/product IDs, positive decimal-string quantity, source reference and UUID idempotency key. This is an authorized receipt into stock, not a procurement or negative-adjustment workflow.
5. Optional configuration: `/pos/setup/customers`, `/pos/setup/promotions`, `/pos/setup/coupons`, `/pos/setup/loyalty-policy`. Loyalty earns only when an explicit spend-per-point policy exists. Full/partial returns reverse original awarded points cumulatively. No redemption or marketing consent workflow is enabled.

All remaining paths below have `/api/v1` prefix. Strict schemas are in `packages/validation/src/pos.ts`; generated OpenAPI describes request bodies.

| API | Behavior |
| --- | --- |
| `GET /pos/terminals`, `/pos/capabilities` | Authorized active terminals, explicit payment/hardware/offline capabilities |
| `GET /pos/products?terminalId=&q=&after=&limit=` | Prefix name/SKU search, escaped SQL patterns, UUID keyset pagination, max 50 results; branch price and stock |
| `GET /pos/lookup?terminalId=&code=` | Exact barcode, PLU, SKU or product ID lookup; ambiguous mappings across products are rejected rather than silently selected |
| `GET /pos/customers?terminalId=&q=` | Bounded member/name/phone lookup within the organization |
| `POST /pos/shifts`, `GET /pos/shifts/current?terminalId=` | Opening float and one active shift per terminal/cashier |
| `POST /pos/quotes` | Resolve basket prices, taxes, active promotions/coupon and customer on the server; immutable 120-second quote |
| `POST /pos/approvals` | Request a discount/refund approval bound to the quote, actual amount, branch, requester/session and safe operation payload |
| `POST /security/approvals/:id/decision` | Existing different-supervisor decision, operation-specific authority and step-up |
| `POST /pos/checkout` | Exact quote, tender array, optional approval ID and UUID idempotency key; atomic durable receipt/stock/tender/audit/outbox |
| `POST /pos/checkout/recover` | With original key: returns committed receipt, or writes a cancellation tombstone under the same transaction lock; late requests using a canceled key cannot commit |
| `POST /pos/payments`, `GET /pos/payments/:id` | Persisted card/QR attempts, currently unavailable; pending attempts can time out, never settle merely from client data |
| `GET /pos/receipts/:reference`, `POST /pos/receipts/:reference/reprint` | Tenant/branch scoped receipt lookup; audited reprint without sale/stock duplication |
| `POST /pos/held`, `GET /pos/held`, `POST /pos/held/:id/resume` | Durable held baskets; non-destructive resume onto the owner's active shift in the same branch; consumed atomically at settlement/re-hold |
| `POST /pos/refunds/quotes`, `POST /pos/refunds` | Remaining-quantity/value checks and same-cash-tender returns, current return policy approval, optional resellable stock return |
| `POST /pos/shifts/:id/cash` | Positive cash in/out with reason, supervisor permission and step-up; cash out cannot exceed expected cash |
| `GET /pos/shifts/:id/reconciliation`, `POST /pos/shifts/:id/close` | Float + applied cash sales − cash refunds + cash in − cash out; persisted count, expectation and variance |

## Calculation and durability

Money uses PostgreSQL `numeric(19,4)` and integer BigInt arithmetic at 1/10,000 LKR; quantities use three decimals. Each-item quantities must be whole numbers. Tender amounts use LKR cents. Rounding is half-up to cents per line, with deterministic coupon remainder allocation. Inclusive tax extracts tax from discounted gross; exclusive tax adds it to discounted net. Promotions use the highest active applicable percentage, competing with rather than stacking on the manual line discount. One fixed/percentage coupon can apply after line discounts, subject to time, branch, minimum spend and atomic usage limit.

Quotes capture product identity/name/unit, quantity, unit price, tax rate/mode, applied discounts and line totals. They guarantee the captured price for 120 seconds, while stock, coupon availability, live session, shift and approvals are revalidated at settlement. Quotes do not reserve stock. Final stock updates are guarded by available quantity and ordered by product ID. Sale rows and stock movement ledgers are immutable through runtime grants and modification triggers. Receipt counters are transactional per branch/business date; returns use the same counter with a distinct document prefix. Idempotency results have no automatic eviction; retention must exceed all operational retry windows.

Split tenders cannot overcharge a noncash method; only cash can generate change. A noncash tender must reference a unique, same-quote, server-verified settled provider attempt. No provider can currently produce that state through the public API. Bank/provider status, settlement callbacks, unknown captures and reconciliation must be implemented and tested in a selected provider adapter before enabling acquiring. Card/PAN data is not accepted.

Returns allocate amounts cumulatively against original line snapshots, so multiple partial returns cannot exceed the original rounded amount. Exchanges use an approved return document followed by a separately paid replacement sale; this is **not** an atomic net exchange or store-credit system. Provider-paid originals cannot be refunded as cash. Cash drawers must have sufficient expected funds for a cash refund.

## Cashier workflow and recovery

Sign in through existing identity, select an authorized terminal and open a float. F2 focuses the keyboard-wedge scanner, F4 the product search and F9 payment. Weighed goods require a stable operator-entered kilogram reading unless a validated scale driver is supplied. Dialogs use native modal focus handling; payment submission has a synchronous in-flight guard.

The authenticated workstation keeps a user/organization-scoped IndexedDB basket, including the original unresolved checkout request/key. Before contacting checkout it durably saves that request. Network failure retains the basket. On recovery, use the original key or the outcome/cancellation action; do not invent a second payment or key. Server receipts remain authoritative if local storage cleanup fails. Browser data is not a secure vault: it stores product/basket/customer identifiers, no password, MFA seed, cookie token, PAN or bridge token. Workstation encryption, account isolation and logout handling remain deployment responsibilities. Clearing browser storage can lose draft recovery; committed transactions remain in PostgreSQL.

Offline sales, offline authentication and privileged offline actions remain disabled. The status is online-only; no branch replication agent or offline payment acceptance is claimed. A paired terminal credential restricts terminal selection; browser selection is a logical till assignment and is not hardware attestation.

## Tests and deployment gates

Run `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:pos:sql`, `pnpm test:hardware`, and `pnpm test:browser:local`. Embedded SQL tests call the real domain services and apply all three migrations; browser tests use isolated fixtures for UI contracts. Neither replaces native service, concurrency, provider certification or device acceptance.

For native SQL acceptance, provide a **disposable** `POS_TEST_DATABASE_URL` with `pos_test` in its database name and run `node scripts/load-env.mjs pnpm test:pos:native`. Migrations execute through Prisma before fixtures. Native identity HTTP acceptance also needs dedicated PostgreSQL/Redis test settings as described in IDENTITY_API.md. Apply [retail runtime grants](../infrastructure/retail-runtime-grants.sql) alongside identity grants using a separate migration owner. Load-test realistic SKU distributions, baskets, peak terminal concurrency and shared stock/coupon hot spots before any 100,000-sales/day capacity claim.
