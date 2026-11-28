# Monitoring and Alerting Checklist

Configure dashboards, actionable alerts, owners, and runbook links for:

- API readiness failures and liveness failures as distinct conditions.
- HTTP 5xx rate, latency percentiles, request saturation, and process restarts.
- PostgreSQL availability, connection-pool exhaustion/wait time, long-running queries, replication lag, storage, and backup age.
- Redis availability, reconnect churn, queue depth/age, failed jobs, and memory/eviction pressure.
- Edge outbox pending age, synchronization lag, retry volume, conflict count, revoked/expired device attempts, and local disk pressure.
- Sales/payment/refund/stock/shift reconciliation differences; alert on any nonzero unexplained mismatch.
- Audit write/chain verification failure and security event delivery failure.
- MFA/step-up failure spikes, lockouts, disabled-user or revoked-terminal access attempts, and unusual cross-branch denials.
- TLS certificate and device certificate expiry/revocation refresh failures.
- Backup/PITR status, latest restore-drill age, and restore failure.

Every alert needs a severity, service owner, escalation path, suppression policy, and tested response procedure. This checklist is not evidence that a production monitoring provider or alert route is configured.

Staging acceptance must include a test alert delivered to the actual escalation route, deliberate DB/Redis unavailability detection, TLS expiry warning, and an audit/log redaction review. These provider-level checks are currently unverified; local readiness probes do not prove alert delivery.
