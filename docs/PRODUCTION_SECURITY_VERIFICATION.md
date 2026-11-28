# Production Security Verification

## Verified in disposable production-mode acceptance

The `pnpm test:production-readiness:disposable` runner starts a unique migrated PostgreSQL/Redis environment and launches the API with `NODE_ENV=production`, `MFA_ENABLED=true`, an HTTPS public application URL, exact trusted origin, and hardware/payments disabled. It exercises actual login/MFA, authenticated requests, expired-step-up denial, CSRF rejection, protected branch creation, production Swagger absence, and cross-organization branch isolation. No live systems or production credentials are used. The `pnpm test:offline:e2e` regression also verifies terminal revocation and offline signing/integrity controls in disposable services.

The captured production-mode disposable API log was scanned for session/cookie/CSRF/password/identity-key value patterns and had 0 matches. The application logger redacts cookies, authorization, CSRF headers, request bodies, passwords, tokens, database URLs, identity keys, and credential fields. This covers the exercised application logger only; it is not an external SIEM/log pipeline audit.

## Required before production

- Store identity, database, Redis, offline-signing, webhook, and mTLS secrets in the approved secret manager; verify access and rotation ownership.
- Enforce HTTPS at ingress and between services according to the approved threat model. Verify TLS chain, hostname, expiry, cipher policy, and device-certificate revocation behavior at the actual ingress/device network.
- Verify MFA enrollment and recovery process, short-lived step-up, CSRF origin policy, RBAC, organization/branch scope, terminal binding, and revoked-device session invalidation using production-like identities.
- Confirm audit retention, integrity verification, access controls, alert delivery, log redaction, and incident response.
- Confirm database least privilege, Redis network/auth/TLS, secret rotation without downtime, key backups, and certificate replacement/revocation drills.
- Run independent dependency/security scans and obtain security/business sign-off.
- For staging, use `STAGING_ARCHITECTURE.md` and pass `pnpm staging:preflight` with secret-manager-mounted files. Verify the actual TLS certificate chain, SANs, expiry, renewal, PostgreSQL CA validation, Redis TLS, and mTLS client certificate revocation at the deployed endpoints.

## Limitations

This local exercise does not validate real TLS ingress, cloud IAM/secret manager, production network segmentation, external SIEM, production identity provider, card provider, printer hardware, or live certificate/terminal fleet behavior.
