# RETAILNEX Enterprise — Prioritized Roadmap

Only work defined by the repository is listed here. Undefined P0-06+ phases are not invented.

## P0 — Release blockers

1. Run and pass native PostgreSQL/Redis onboarding and POS acceptance.
2. Resolve offline authorization issuance, artifact caching, edge disconnect/restart/reconnect and central posting.
3. Add disposable mTLS/device certificate tests and revocation behavior.
4. Complete provider-neutral payment persistence/reconciliation integration and test an approved provider sandbox when credentials are supplied.
5. Verify opening-stock valuation/accounting and report reconciliation through real APIs.

## P1 — Production operations

1. Backup/restore rehearsal and monitored deployment checks.
2. Permissioned report exports and background export jobs.
3. Hardware certification for printers, drawers, scanners and acquiring terminals.
4. Load/concurrency testing against the supported deployment topology.

## External prerequisites

- Approved card/QR provider and sandbox credentials.
- Payment-terminal/QR certification and test devices.
- Production PKI/certificates for edge mTLS.
- Reachable disposable or hosted PostgreSQL/Redis environment for native acceptance.

## Evidence rule

A feature is complete only after real API persistence, authorization checks and automated evidence. A rendered page or successful build is not completion evidence.
