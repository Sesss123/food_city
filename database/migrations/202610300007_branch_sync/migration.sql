BEGIN;
CREATE SCHEMA IF NOT EXISTS branch_sync;
CREATE TABLE branch_sync.devices (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES "Organization"("id"),
  branch_id uuid NOT NULL REFERENCES "Branch"("id"),
  device_fingerprint varchar(128) NOT NULL,
  certificate_serial varchar(128) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','expired')),
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (organization_id, device_fingerprint),
  UNIQUE (organization_id, certificate_serial)
);
CREATE TABLE branch_sync.events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES "Organization"("id"),
  branch_id uuid NOT NULL REFERENCES "Branch"("id"),
  device_id uuid NOT NULL REFERENCES branch_sync.devices(id),
  sequence bigint NOT NULL CHECK (sequence > 0),
  event_type varchar(128) NOT NULL,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  state varchar(20) NOT NULL DEFAULT 'accepted' CHECK (state IN ('accepted','processed','quarantined','rejected')),
  error_code varchar(64),
  UNIQUE (branch_id, sequence),
  UNIQUE (organization_id, id)
);
CREATE TABLE branch_sync.checkpoints (
  organization_id uuid NOT NULL REFERENCES "Organization"("id"),
  branch_id uuid NOT NULL REFERENCES "Branch"("id"),
  consumer varchar(128) NOT NULL,
  last_sequence bigint NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, consumer)
);
CREATE INDEX branch_sync_events_pending ON branch_sync.events(branch_id, state, sequence);
CREATE INDEX branch_sync_events_received ON branch_sync.events(organization_id, received_at);
CREATE OR REPLACE FUNCTION branch_sync.no_mutate_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id<>OLD.id OR NEW.organization_id<>OLD.organization_id OR NEW.branch_id<>OLD.branch_id OR NEW.device_id<>OLD.device_id OR NEW.sequence<>OLD.sequence OR NEW.event_type<>OLD.event_type OR NEW.payload<>OLD.payload OR NEW.occurred_at<>OLD.occurred_at OR NEW.received_at<>OLD.received_at THEN RAISE EXCEPTION 'branch sync event payload is immutable'; END IF; RETURN NEW; END $$;
CREATE TRIGGER branch_sync_events_immutable BEFORE UPDATE OR DELETE ON branch_sync.events FOR EACH ROW EXECUTE FUNCTION branch_sync.no_mutate_event();
REVOKE UPDATE, DELETE, TRUNCATE ON branch_sync.events FROM PUBLIC;
COMMIT;
