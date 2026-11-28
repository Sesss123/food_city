# Backup and Disaster Recovery

## Required production controls

- Enable provider-managed encrypted backups and point-in-time recovery for PostgreSQL; define retention, region/account separation, key ownership, and alerting.
- Encrypt exports in transit and at rest, restrict restore credentials, and keep backup access separate from application runtime credentials.
- Back up deployment/configuration metadata and signing-key/certificate lifecycle material through approved secret-management procedures. Never put secrets in a database dump or repository.
- Protect edge SQLite journals with host-level encrypted storage and a documented device recovery procedure. Preserve pending/conflicted outbox rows during restore or replacement.
- Schedule restore drills and retain evidence, recovered row/checksum comparisons, and measured restore time.

## Local drill evidence

`pnpm test:backup-restore:disposable` PASS (exit 0): isolated PostgreSQL/Redis Compose source, 450,398-byte custom-format archive, restore into a separate disposable PostgreSQL container/network namespace, and matching counts for 120 tables plus a SHA-256 comparison of representative organization, branch, user identity fields, role grants, and audit-chain records. Dump took 1,244ms; restore including target container startup took 13,762ms. The runner removed only its uniquely named restore container, its owned Compose project, and temporary archive. These measurements describe a small local logical dump/restore; they do not measure provider PITR, cross-region recovery, or production RPO/RTO.

## Draft objectives (approval required)

- Draft RPO: 5 minutes.
- Draft RTO: 60 minutes.

These are planning targets only, not measured or approved service objectives. The production provider's PITR granularity, backup cadence, restore capacity, and business approval must be confirmed before publication as targets.

No managed PITR, cross-account restore, encrypted backup-retention, or independent-region recovery test has run.

## Restore drill checklist

1. Select a recent encrypted backup and a separate isolated restore destination.
2. Verify backup identity, age, integrity, and key availability.
3. Restore with no production network route and no production application credentials.
4. Apply the documented compatibility checks and validate representative tenant, audit, sales, payment, refund, stock, and outbox records.
5. Record start/end times, point-in-time, discrepancies, operator, and cleanup evidence.
6. Securely remove temporary plaintext artifacts after verification.
