BEGIN;

CREATE TABLE branch_sync.offline_conflicts (
  sale_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES "Organization"("id"),
  branch_id uuid NOT NULL REFERENCES "Branch"(id),
  terminal_id uuid NOT NULL REFERENCES "Terminal"(id),
  cashier_id uuid NOT NULL REFERENCES "User"(id),
  shift_id uuid NOT NULL REFERENCES retail.shifts(id),
  sale_created_at timestamptz NOT NULL,
  payload_text text NOT NULL CHECK (octet_length(payload_text) <= 262144),
  payload_hash char(64) NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  error_code varchar(64) NOT NULL CHECK (error_code ~ '^[A-Z0-9_]{1,64}$'),
  last_error varchar(500) NOT NULL,
  retry_attempts integer NOT NULL DEFAULT 0 CHECK (retry_attempts >= 0),
  status varchar(24) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ESCALATED','RETRY_REQUESTED','VOIDED','RESOLVED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  resolved_by uuid REFERENCES "User"(id),
  resolution_reason varchar(500),
  resolved_at timestamptz,
  CHECK ((status IN ('RETRY_REQUESTED','VOIDED','RESOLVED') AND resolved_by IS NOT NULL AND resolution_reason IS NOT NULL AND resolved_at IS NOT NULL) OR status IN ('OPEN','ESCALATED'))
);
CREATE INDEX branch_sync_offline_conflicts_branch_status
  ON branch_sync.offline_conflicts(organization_id, branch_id, status, created_at DESC);

CREATE OR REPLACE FUNCTION branch_sync.guard_offline_conflict_identity()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.sale_id IS DISTINCT FROM OLD.sale_id
    OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
    OR NEW.branch_id IS DISTINCT FROM OLD.branch_id
    OR NEW.terminal_id IS DISTINCT FROM OLD.terminal_id
    OR NEW.cashier_id IS DISTINCT FROM OLD.cashier_id
    OR NEW.shift_id IS DISTINCT FROM OLD.shift_id
    OR NEW.sale_created_at IS DISTINCT FROM OLD.sale_created_at
    OR NEW.payload_text IS DISTINCT FROM OLD.payload_text
    OR NEW.payload_hash IS DISTINCT FROM OLD.payload_hash THEN
    RAISE EXCEPTION 'offline conflict identity and original payload are immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER branch_sync_offline_conflicts_identity_immutable
  BEFORE UPDATE ON branch_sync.offline_conflicts
  FOR EACH ROW EXECUTE FUNCTION branch_sync.guard_offline_conflict_identity();

CREATE TABLE branch_sync.offline_conflict_events (
  id uuid PRIMARY KEY,
  conflict_sale_id uuid NOT NULL REFERENCES branch_sync.offline_conflicts(sale_id),
  organization_id uuid NOT NULL REFERENCES "Organization"("id"),
  branch_id uuid NOT NULL REFERENCES "Branch"(id),
  actor_id uuid NOT NULL REFERENCES "User"(id),
  action varchar(32) NOT NULL CHECK (action IN ('REPORTED','REVIEWED','RETRY_REQUESTED','RETRY_FAILED','RETRY_SUCCEEDED','VOIDED','ESCALATED')),
  reason varchar(500) NOT NULL,
  payload_hash char(64) NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(conflict_sale_id, request_id)
);
CREATE INDEX branch_sync_offline_conflict_events_history
  ON branch_sync.offline_conflict_events(organization_id, conflict_sale_id, created_at);

CREATE OR REPLACE FUNCTION branch_sync.no_mutate_offline_conflict_event()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'offline conflict history is immutable'; END $$;
CREATE TRIGGER branch_sync_offline_conflict_events_immutable
  BEFORE UPDATE OR DELETE ON branch_sync.offline_conflict_events
  FOR EACH ROW EXECUTE FUNCTION branch_sync.no_mutate_offline_conflict_event();
REVOKE UPDATE, DELETE, TRUNCATE ON branch_sync.offline_conflict_events FROM PUBLIC;

COMMIT;
