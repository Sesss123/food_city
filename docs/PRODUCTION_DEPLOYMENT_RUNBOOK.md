# Production Deployment Runbook

## Scope and safety

This runbook is a preparation guide. No live production system was accessed during local acceptance. Execute a future rollout only under an approved change window, with the service owner and database operator present.

The production-like staging topology and preflight are documented in `STAGING_ARCHITECTURE.md` and `infrastructure/staging.compose.yaml`. Staging images must be pinned by digest; secret values are mounted from the approved secret manager and are not stored in Compose environment files.

## Before a release

1. Confirm the release commit, migration list, rollback decision owner, and maintenance/communication window.
2. Confirm the backup operator has a recent successful restore drill and that database point-in-time recovery (PITR) is enabled by the production provider.
3. Obtain secrets from the approved secret manager. Never copy `.env`, local test credentials, signing keys, MFA secrets, or database dumps into source control or deployment logs.
4. Provision separate runtime and migration database roles. Runtime permissions must not include schema ownership or unrestricted DDL.
5. Confirm stable PostgreSQL and Redis service endpoints, private network access, TLS policy, capacity, and managed failover behavior.
6. Configure HTTPS ingress and trusted `PUBLIC_APP_URL`; configure exact `CORS_ORIGINS`. Configure `MFA_ENABLED=true`, identity encryption/audit keys, offline signing keys, and complete device mTLS material where the service is used.
7. Keep hardware and external payment integrations disabled until their real supported provider/device configuration and acceptance are approved.
8. Run CI and disposable API/browser acceptance on the exact release artifact. Run `pnpm staging:preflight` in the staging secret-injected environment, validate the Compose model, and review migration output and security/audit logs.

## Deployment sequence

1. Capture and verify a pre-deployment backup; record its identifier and timestamp.
2. Apply additive migrations once using the migration role. Do not run `database/rollback.sql` against an established production database; it is a guarded first-install teardown utility, not a production rollback mechanism.
3. Deploy API instances with readiness probes configured against `/api/v1/health/ready`; use `/api/v1/health/live` only for liveness.
4. Wait for every instance to pass readiness, then deploy web/edge components using the versioned rollout plan. Keep old compatible instances available through the observation window.
5. Verify MFA login, step-up protected actions, branch authorization, terminal/device checks, audit writes, and an approved low-risk business smoke test.
6. Monitor error rate, latency, DB pool, Redis, sync backlog/conflicts, inventory and financial reconciliation. Stop rollout on unexplained integrity or authorization errors.

## Go/no-go

Proceed only after backup/restore, TLS ingress, secrets, monitoring/alert routing, provider failover, workload capacity, RPO/RTO approval, and business-owner sign-off are evidenced for the actual target environment. Disposable tests are not a production deployment approval.

Local production-mode disposable evidence is recorded in `PRODUCTION_READINESS_ACCEPTANCE.md`. It verifies recovery on a fixed local dependency endpoint without restarting the API, not managed-provider failover or target network behavior.
