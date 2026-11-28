# P0 Master Implementation Matrix (Payment Addendum)

| Area | Status | Evidence |
|---|---|---|
| Cash checkout | VERIFIED COMPLETE | Existing checkout engine and native 13-stage run |
| Card/QR provider adapter | BLOCKED BY EXTERNAL DEPENDENCY | No selected provider or credentials; `apps/api/src/pos/payments.ts` intentionally reports unavailable |
| Signed webhook ingress | IMPLEMENTED BUT UNVERIFIED WITH A REAL PROVIDER | `apps/api/src/pos/payment-webhooks.ts`, migration `202611010009_payment_webhooks` |
| Webhook replay/idempotency | IMPLEMENTED | Unique `(provider,event_id)` and unit signature tests |
| Settlement reconciliation | MISSING PROVIDER INTEGRATION | No provider settlement feed/configuration |
| Real sandbox payment/refund | BLOCKED | Provider enrollment and sandbox credentials unavailable |
| Payment state transitions | IMPLEMENTED | `apps/api/src/pos/payments.ts`, deterministic unit tests |
| Reconciliation foundation | IMPLEMENTED BUT UNVERIFIED WITH PROVIDER | `apps/api/src/pos/reconciliation.ts`, migration `202611010010_payment_reconciliation` |
| Offline durable journal | IMPLEMENTED BUT UNVERIFIED IN DEPLOYED EDGE | `apps/api/src/sync/offline-journal.ts`, deterministic restart test |
| Offline central sale synchronization | BLOCKED | Existing sync persists events but has no atomic offline-sale posting contract |
| Offline sale posting endpoint | IMPLEMENTED BUT UNVERIFIED OFFLINE | `POST /api/v1/pos/offline/sales`, existing checkout idempotency and central transaction path |
| Edge synchronization worker | IMPLEMENTED BUT UNVERIFIED IN DEPLOYMENT | `apps/api/src/sync/edge-worker.ts` |
| Signed offline authorization | IMPLEMENTED BUT NOT DEPLOYED | `apps/api/src/sync/offline-security.ts` |
| Signed catalog snapshots | IMPLEMENTED CRYPTOGRAPHIC PRIMITIVE; ISSUER BLOCKED | `apps/api/src/sync/offline-security.ts` |
| Separate edge daemon | IMPLEMENTED BUT UNVERIFIED IN DEPLOYMENT | `scripts/branch-edge-daemon.ts` |
| Offline authorization issuance | IMPLEMENTED BUT UNVERIFIED E2E | `POST /api/v1/sync/offline/authorization` |
| Signed snapshot API | IMPLEMENTED BUT UNVERIFIED E2E | `GET /api/v1/sync/offline/snapshot/:branchId` |
| Edge authorization/snapshot cache | IMPLEMENTED BUT UNVERIFIED DEPLOYMENT | `OfflineJournal.cacheAuthorization/cacheSnapshot` |
| Offline signed-snapshot cash journal | IMPLEMENTED BUT UNVERIFIED CENTRAL E2E | `OfflineJournal.recordCashSale`, daemon `/offline/sale` |
| Trusted edge keyring | IMPLEMENTED BUT UNVERIFIED DEPLOYMENT | `OfflineJournal.provisionTrustedKey/revokeTrustedKey` |
| Full offline P0-05 acceptance | BLOCKED | No executed disconnect/restart/reconnect PostgreSQL E2E evidence |
| P0-05L signed artifact issuance | BLOCKED | Harness startup is verified; production MFA/step-up artifact calls are not yet wired |
| P0-05L disposable TLS | NOT EXECUTED | API currently starts HTTP; no disposable CA/certificate test |
| P0-05L offline PostgreSQL sale | NOT EXECUTED | No SQLite-to-central sale synchronization assertion |
| P0-05H acceptance runner | IMPLEMENTED BUT BLOCKED | `scripts/offline-e2e.mjs`; fails closed until real disposable edge orchestration is implemented |
| Offline mTLS acceptance | NOT EXECUTED | No disposable CA/certificate integration harness |
| Stock conflict approval | PARTIAL | Durable conflict preservation exists; approved reconciliation workflow unverified |
