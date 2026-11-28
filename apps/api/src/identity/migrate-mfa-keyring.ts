import { Pool } from "pg";
import { identityConfig } from "./config.js";
import { mfaKeyring } from "./keyrings.js";
import { reencryptWithKeyring } from "./crypto.js";

const batchSize = 100;
type Job = { active_key_id: string; last_user_id: string | null; completed_at: Date | null };
type Credential = { user_id: string; encrypted_secret: string };

/** Resumable, row-locked re-encryption. Each batch commits ciphertext and cursor together. */
async function main() {
  const config = identityConfig();
  const ring = mfaKeyring(config);
  if (ring.activeKeyId === "legacy") throw new Error("Set a new versioned IDENTITY_MFA_ACTIVE_KEY_ID before migrating ciphertext");
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl || !/^postgres(?:ql)?:\/\//i.test(databaseUrl)) throw new Error("An explicit PostgreSQL DATABASE_URL is required");
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  let processed = 0;
  let fullRescans = 0;
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('retailnex:mfa-key-rotation'))");
    for (;;) {
      await client.query("BEGIN");
      try {
        const current = await client.query<Job>("SELECT * FROM identity.key_rotation_jobs WHERE family='mfa' FOR UPDATE");
        let job = current.rows[0];
        if (!job) {
          await client.query("INSERT INTO identity.key_rotation_jobs(family,active_key_id) VALUES('mfa',$1)", [ring.activeKeyId]);
          job = { active_key_id: ring.activeKeyId, last_user_id: null, completed_at: null };
        } else if (job.active_key_id !== ring.activeKeyId) {
          if (!job.completed_at) throw new Error("An incomplete MFA rotation must resume with its original active key ID");
          await client.query("UPDATE identity.key_rotation_jobs SET active_key_id=$1,last_user_id=NULL,completed_at=NULL,updated_at=now() WHERE family='mfa'", [ring.activeKeyId]);
          job = { active_key_id: ring.activeKeyId, last_user_id: null, completed_at: null };
        }
        if (job.completed_at) {
          const pending = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM identity.mfa_credentials WHERE encrypted_secret NOT LIKE $1", [`v2.${ring.activeKeyId}.%`]);
          if (pending.rows[0]?.count === "0") {
            await client.query("COMMIT");
            break;
          }
          if (++fullRescans > 3) throw new Error("Legacy MFA ciphertext remains while concurrent writers are active; stop old writers and rerun");
          await client.query("UPDATE identity.key_rotation_jobs SET last_user_id=NULL,completed_at=NULL,updated_at=now() WHERE family='mfa'");
          await client.query("COMMIT");
          continue;
        }
        const rows = await client.query<Credential>(
          "SELECT user_id::text,encrypted_secret FROM identity.mfa_credentials WHERE ($1::uuid IS NULL OR user_id>$1::uuid) ORDER BY user_id LIMIT $2 FOR UPDATE",
          [job.last_user_id, batchSize],
        );
        for (const row of rows.rows) {
          const next = reencryptWithKeyring(ring, row.user_id, row.encrypted_secret);
          if (next !== row.encrypted_secret)
            await client.query("UPDATE identity.mfa_credentials SET encrypted_secret=$2 WHERE user_id=$1", [row.user_id, next]);
          processed++;
        }
        if (rows.rows.length < batchSize) {
          await client.query("UPDATE identity.key_rotation_jobs SET completed_at=now(),updated_at=now() WHERE family='mfa'");
        } else {
          await client.query("UPDATE identity.key_rotation_jobs SET last_user_id=$1,updated_at=now() WHERE family='mfa'", [rows.rows.at(-1)!.user_id]);
        }
        await client.query("COMMIT");
        if (rows.rows.length < batchSize) break;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    const [legacy, remaining] = await Promise.all([
      client.query<{ count: string }>("SELECT count(*)::text AS count FROM identity.recovery_codes WHERE key_id IS NULL OR key_id='legacy'"),
      client.query<{ count: string }>("SELECT count(*)::text AS count FROM identity.mfa_credentials WHERE encrypted_secret NOT LIKE $1", [`v2.${ring.activeKeyId}.%`]),
    ]);
    if (remaining.rows[0]?.count !== "0") throw new Error("Legacy MFA ciphertext remains; migration completion is not verified");
    process.stdout.write(JSON.stringify({ family: "mfa", activeKeyId: ring.activeKeyId, processed, completed: true, remainingLegacyCiphertexts: remaining.rows[0]?.count ?? "unknown", legacyRecoveryCodesRetainingLegacyKey: legacy.rows[0]?.count ?? "0" }) + "\n");
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('retailnex:mfa-key-rotation'))").catch(() => undefined);
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`MFA key rotation failed: ${(error as Error).message}\n`);
  process.exitCode = 1;
});
