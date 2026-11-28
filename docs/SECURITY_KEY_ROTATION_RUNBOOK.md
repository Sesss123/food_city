# RETAILNEX Security Key Rotation Runbook

## Scope and compatibility

This procedure covers MFA-seed encryption, CSRF HMAC verification, the append-only audit chain, and Ed25519 offline authorization/snapshot signing. Session and device credentials are random opaque bearer values stored as hashes in PostgreSQL; the application does **not** issue JWTs and has no JWT signing key. Session/device revocation and expiry remain database checks. Recovery-code hashes and queued password-reset mail also depend on the legacy MFA key until their old rows/jobs are consumed or replaced.

Key values are never committed or printed. Generate synthetic keys only for local tests. For a real environment, use the approved KMS/secret manager to produce 32-byte random keys, publish mounted files with least-privilege read access, and back them up under the same protection as encrypted database backups.

## Normal rotation

### 1. Prepare and deploy compatibility

1. Confirm a verified database backup and restore drill.
2. Deploy a release that understands key IDs, the additive `202611070017_versioned_security_key_rotation` migration, and retained keyrings **while active IDs still equal `legacy`**. This release continues emitting legacy MFA ciphertext/audit hashes, so it remains compatible with the previous data format.
3. Check readiness, MFA login, audit verification, CSRF, and offline sync before proceeding.
4. Ensure every API instance, migration job, and edge daemon is running a keyring-aware compatible release before activation.

### 2. Generate and mount keys

Generate a fresh independent 32-byte key for each family. Store each JSON key map in a mounted secret file, for example:

```json
{"legacy":"<retained 64-hex key>","mfa-2026-11":"<new 64-hex key>"}
```

Configure `IDENTITY_MFA_KEYRING_FILE`, `IDENTITY_AUDIT_KEYRING_FILE`, and `IDENTITY_CSRF_KEYRING_FILE`, plus the corresponding `*_ACTIVE_KEY_ID`. Keep the original `IDENTITY_*_KEY_FILE` values available as the explicit legacy fallback while legacy data remains. Validate with `pnpm test:staging` and a non-production secret set. Never put JSON key contents in Compose, shell history, CI output, or application logs.

### 3. Activate and migrate MFA

1. Change `IDENTITY_MFA_ACTIVE_KEY_ID` to the new ID with both old and new keys in the ring.
2. Roll the API fleet using the compatibility-aware release; new MFA enrollment and queued reset mail now use the active ID.
3. Run `pnpm --filter @retail/api security:migrate-mfa-keyring` once with the same `DATABASE_URL` and mounted keyring. The script takes a PostgreSQL advisory lock, locks bounded rows, and commits ciphertext updates and its durable cursor in each transaction. Rerun after a crash with the **same active key ID and ring**. It refuses to resume an incomplete job under a different active ID.
4. Verify the job is complete, all MFA ciphertexts authenticate as `v2.<active-id>...`, and MFA login/step-up succeeds. Check `legacyRecoveryCodesRetainingLegacyKey`; existing one-time recovery hashes cannot be re-encrypted without their plaintext. Users must regenerate recovery codes before the old key can be retired. Allow queued password-reset jobs to drain as well.

### 4. Activate audit and CSRF keys

1. Activate the audit key only after all writers understand `audit_records.key_id` and versioned hash verification.
2. A privileged user with global `security.audit.verify`, MFA, fresh step-up, and CSRF sends `POST /api/v1/security/audit/key-rotation` with `{ "previousKeyId": "legacy", "reason": "..." }`. The request appends the explicit immutable transition event using the active key.
3. Run `GET /api/v1/security/audit/verify`; preserve the returned checkpoint and key ID. Never re-sign historical rows. Retain each historical audit key for as long as those rows must be independently verified.
4. Activate the CSRF key with the old and new keys retained. Existing signed CSRF cookies validate during overlap; newly issued cookies use the active key. Retain the old key for at least the maximum CSRF-cookie lifetime and session refresh window.

### 5. Offline device-signing rotation

1. Generate a new Ed25519 pair and unique `OFFLINE_SIGNING_KEY_ID`.
2. Independently provision the new public key to each authorized edge trust store before issuing artifacts under that ID. Key IDs are immutable; never rebind a retired ID to another public key.
3. Issue and verify new authorization/snapshot envelopes. Keep the old trusted public key until all old authorizations expire and every dependent offline outbox has synchronized or entered an explicitly resolved state.
4. Revoke/retire the old key ID only after that drain. Continue enforcing central terminal revocation and device authentication at sync; signing-key overlap does not override device status.

## Verification and retirement gates

Retire a key only after all of the following apply to its family:

- MFA: migration job complete, no ciphertext with that key ID, no unconsumed legacy recovery codes, and reset-mail queues drained.
- Audit: retain old verification keys while historical records signed by them are in scope; do not delete them as part of routine rotation.
- CSRF: overlap duration elapsed and old sessions/cookies have expired or been revoked.
- Offline signing: all signed artifacts expired and related outboxes synchronized/resolved; edge revocation state confirmed.

Verify with disposable environments before production change. The local acceptance command is `pnpm test:security:key-rotation`; broader disposable regressions are `pnpm test:security`, `pnpm test:offline`, `pnpm test:native`, and `pnpm test:staging`.

## Emergency rotation

For suspected compromise, preserve a forensic copy of key IDs and timestamps without exposing the key value. Add a new key ID and deploy the overlap ring immediately. Revoke the compromised offline key ID at all edges and centrally, issue replacement device authorizations, and investigate whether active sessions/recovery codes need revocation. Do not delete the compromised audit key: verification evidence must remain available in a restricted archive. For an MFA key compromise, force MFA re-enrollment/recovery-code replacement according to incident policy after confirming the replacement ring is deployed.

## Backup recovery and rollback

- Restore the database and the matching versioned keyring snapshot together into an isolated environment first. A database without its required decrypt/verification keys is intentionally unavailable rather than silently accepted.
- Recovery of an incomplete MFA job requires its exact active key ID and retained ring. A transaction crash cannot advance ciphertext without its cursor or vice versa.
- Rollback is supported only to a release that understands the additive schema and every active ciphertext/audit key ID. A pre-rotation binary cannot verify records written with a new audit key or decrypt `v2` ciphertext. Keep active IDs and the new release during rollback; do not revert key configuration independently.
- Never automatically roll back or rewrite audit rows, financial data, or key-rotation state.

## Local acceptance boundaries

Disposable acceptance covers legacy MFA decryption, versioned re-encryption, injected transaction failure and resume, idempotent rerun, authenticated MFA after migration, CSRF overlap across process restart, and audit verification across a key transition. It does not verify a managed KMS, production secret-manager permissions, multi-region failover, or actual edge hardware deployment. Those remain separate staging/production gates.
