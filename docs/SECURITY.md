# Security and operations

Use `.env.example` as documentation. `scripts/setup-env.mjs` creates random local PostgreSQL/Redis credentials, refuses overwrites, and never prints credentials. `.env` and all environment files except the example are ignored. Restrict Windows file ACLs for local secrets and use a managed secret store in production. Never log environment validation payloads, bearer tokens, customer data or database URLs.

The local PostgreSQL image provisions an administrative development role. Production must use a separate migration owner and a restricted application role without DDL, database creation or superuser permissions. Grant only necessary table access; audit records must not be editable or deletable by the runtime role. Backup encryption, retention, restoration testing and point-in-time recovery require an environment-specific runbook.

Authentication checks a random bearer token against its stored SHA-256 digest and rejects revoked, expired and inactive sessions. Token issuance is intentionally absent pending an approved identity integration. Tokens must have at least 256 bits of entropy and be transported over TLS; never place them in URLs or browser localStorage. No endpoint accepts a user-supplied organization as proof of access.

CORS allows explicit configured origins only. Helmet supplies baseline headers; production frontends must define a CSP compatible with their hosting topology. Apply TLS, rate limiting, request timeouts and network policy at the ingress. Swagger is disabled in production. Public health routes expose dependency booleans only. Authenticated metrics must be scraped through a securely provisioned service identity.

Session cleanup, enrollment, MFA, branch-scoped permissions, abuse protection and access review are next-phase requirements. This foundation does not claim OWASP ASVS certification, PCI DSS compliance, or Sri Lankan tax/fiscal compliance. Validate relevant legal requirements with qualified advisers before processing real sales.

Migrations are forward-applied once. For data-bearing systems, prefer a reviewed compensating migration over rollback. Never run the initial rollback against a live deployment. Queue payloads must contain event references or non-sensitive data. Add handlers with idempotent inbox writes before enabling delivery workers.
