# Rollback Runbook

## Principles

- Protect transaction history and avoid destructive schema rollback.
- Prefer rolling application instances back to the last compatible release when the schema remains backward compatible.
- For non-backward-compatible migrations, stop and use an approved forward-fix or restore plan with the database owner; do not improvise a production restore.

## Procedure

1. Declare the incident and freeze further rollout. Record release, migration, start time, affected tenant/branch scope, and incident lead.
2. Preserve logs, audit events, edge outbox/journal evidence, and current deployment metadata. Do not purge queues or journals.
3. If application-only regression: shift traffic to the prior verified image, keep schema unchanged, and verify health, login/MFA/step-up, terminal status, and business APIs.
4. If data/schema integrity is uncertain: stop writes only under incident command; take a protected snapshot and involve the DBA. Choose point-in-time recovery or a forward repair according to the approved recovery plan.
5. Reconcile sales, tenders, refunds, stock movements, shifts, and offline synchronization before resuming affected workflows.
6. Record approval, actions, evidence, timestamps, and residual data loss or replay risk. Notify affected owners.

## Versioned image release

Record the current and previous API/Admin/POS/Warehouse image digests and migration range in the release record before deployment. Deploy a single immutable release manifest at a time. To roll back an application-only regression, redeploy the previous image digests while leaving the schema in place, then run readiness and authenticated business smoke tests. Rollback is allowed only when the old application is compatible with every migration already applied. Do not run SQL down-migrations or the repository's first-install teardown script as a release rollback. Schema incompatibility requires an approved forward fix or DBA-led point-in-time restore. This procedure is not yet exercised against two deployed RETAILNEX image versions.

## Validation

Run readiness and the incident-specific authenticated smoke test after rollback. Confirm no duplicate financial postings, no lost offline journals, and complete audit trail. This repository's disposable tests do not prove production rollback duration or provider-specific restore behavior.
