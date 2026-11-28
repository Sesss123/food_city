BEGIN;

-- Additive only: existing rows remain readable as the legacy key version.
ALTER TABLE identity.audit_records ADD COLUMN key_id text;
ALTER TABLE identity.recovery_codes ADD COLUMN key_id text;

CREATE TABLE identity.key_rotation_jobs (
  family text PRIMARY KEY CHECK (family IN ('mfa')),
  active_key_id text NOT NULL,
  last_user_id uuid,
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
