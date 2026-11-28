# RETAILNEX staging architecture

Status: repository-local deployment template prepared; no staging account, host, DNS, secret manager, managed database, Redis service, or alert provider was accessed.

## Topology

`infrastructure/staging.compose.yaml` is an application deployment skeleton. It expects immutable, digest-pinned API/Admin/POS/Warehouse/ingress OCI images and explicitly selected RFC1918/ULA bind interfaces. The nginx ingress template redirects HTTP to HTTPS, serves TLS 1.2/1.3, sends HSTS and security headers, and keeps each web app same-origin with `/api` so secure `__Host-` cookies and exact-origin CSRF checks remain applicable. Its access log deliberately omits request URI, query, cookies and headers. The API and web services have no published host ports. PostgreSQL and Redis are external managed staging dependencies; the API accepts their secret-mounted URLs through `*_FILE` variables.

The staging PostgreSQL URL must use `sslmode=verify-full` and `/run/secrets/database_ca_certificate`; Redis must use authenticated `rediss://`. API startup/readiness remains `/api/v1/health/live` and `/api/v1/health/ready`; readiness requires PostgreSQL and Redis. MFA is required. Payments and hardware stay disabled until their separate acceptance gates are approved. Offline signing and branch-sync mTLS keys/certificates are mounted as secrets. The branch-sync TLS listener is published only on a specific staging private-interface IP (`STAGING_SYNC_BIND_ADDRESS`); firewall/VPN allowlisting remains the staging operator's responsibility.

## Pre-deployment gate

1. Obtain hostnames, image digests, DB/Redis secret mounts, TLS certificate/key, PostgreSQL CA, offline signing pair, identity keys, and branch-sync client-auth material from the approved staging providers. Never add values to tracked files.
2. Run `pnpm staging:preflight` in an environment populated from the secret manager. It verifies production/MFA flags, exact HTTPS origins, immutable image digests, TLS certificate SAN/key match, PostgreSQL CA and `verify-full`, authenticated Redis TLS, identity key shape, Ed25519 signing pair, and branch-sync certificate/key/CA. It prints check status only; it does not print values.
3. Validate Compose with the same environment: `docker compose --env-file <absolute-staging-env-file> -f infrastructure/staging.compose.yaml config --quiet`. The env file should contain image references, hostnames, file paths, and bind address only; secret contents belong in mounted files. Keep it outside source control and restrict access.
4. Build/sign/publish release images in CI. Record commit, migration range, and each image digest as one release manifest. Run additive migrations using the separately controlled migration identity and migration artifact. Wait for health/readiness before directing staging traffic.
5. Run authenticated POS, Admin and Inventory acceptance plus offline sync and reconciliation against the staging providers, then verify alerts arrive at the named on-call route.

The template does not create or manage cloud databases, secret managers, image registries, DNS, cert issuance/renewal, alert routing, or migration approval. A successful preflight only means configuration is structurally eligible for deployment review; it is not deployment or production approval.

## Secret rotation

- Database and Redis credentials: provision the replacement credential with provider-supported overlap, write it to a new secret version, update the mounted-file reference, roll/restart API instances, verify readiness and a real authenticated request, then revoke the old credential. Redis must retain TLS and authentication throughout.
- TLS ingress and branch-sync certificates: stage a new certificate/key pair with the same validated names/CA, roll the listener, verify clients and expiry alerts, then revoke the previous certificate through the CA. Keep client-certificate revocation refresh evidence.
- Offline signing: generate a new Ed25519 pair and new `STAGING_OFFLINE_SIGNING_KEY_ID`; publish the public key to edge trust stores and prove refresh/rotation before signing with it. Do not remove an old trusted key while any valid authorization/outbox may still depend on it. Key overlap/rotation on deployed staging devices has not been exercised.
- CSRF key: replacement invalidates existing CSRF tokens; deploy with a controlled user reauthentication window and verify fresh CSRF issuance before retiring old pods.
- MFA, CSRF, and audit keyrings now support retained verification/decryption keys and explicit active key IDs. MFA ciphertext migration is additive and resumable through `pnpm --filter @retail/api security:migrate-mfa-keyring`; audit rows retain historical key IDs and immutable hashes. Local disposable acceptance is required before staging activation. Managed secret-store deployment and hosted staging rotation have not been tested, so staging remains NO-GO until those external checks pass. See [Security Key Rotation Runbook](SECURITY_KEY_ROTATION_RUNBOOK.md).

## Versioning and rollback

Pin every service image by digest. Save the prior release manifest and migration range before deploy. Roll application images back only if the current schema remains compatible with that release. Never automatically reverse migrations. For incompatible schema/data, stop and use the approved DBA forward-fix or restore decision. See `ROLLBACK_RUNBOOK.md`.

## Current local evidence

The disposable production-mode API and backup/restore results are in `PRODUCTION_READINESS_ACCEPTANCE.md`. The staging template itself has not been deployed or tested against provider infrastructure. TLS handshake, managed service failover, secret rotation, alert delivery, actual release rollback, and staging business-owner acceptance remain unverified.

