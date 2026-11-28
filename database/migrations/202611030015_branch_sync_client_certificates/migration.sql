BEGIN;
ALTER TABLE branch_sync.devices
  ADD COLUMN certificate_not_before timestamptz,
  ADD COLUMN certificate_not_after timestamptz,
  ADD CONSTRAINT branch_sync_device_certificate_window
    CHECK (certificate_not_before IS NULL OR certificate_not_after IS NULL OR certificate_not_before < certificate_not_after);

-- X.509 serials/fingerprints identify a client globally. Do not permit the same
-- leaf certificate to be enrolled in multiple organizations with different scope.
CREATE UNIQUE INDEX branch_sync_client_certificate_serial_uq
  ON branch_sync.devices(certificate_serial)
  WHERE certificate_not_before IS NOT NULL AND certificate_not_after IS NOT NULL;
CREATE UNIQUE INDEX branch_sync_client_certificate_fingerprint_uq
  ON branch_sync.devices(device_fingerprint)
  WHERE certificate_not_before IS NOT NULL AND certificate_not_after IS NOT NULL;

CREATE TABLE branch_sync.certificate_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES "Organization"("id"),
  branch_id uuid NOT NULL REFERENCES "Branch"("id"),
  device_id uuid NOT NULL REFERENCES branch_sync.devices(id),
  action varchar(16) NOT NULL CHECK (action IN ('enrolled','rotated','revoked')),
  certificate_serial varchar(128) NOT NULL,
  device_fingerprint varchar(128) NOT NULL,
  replaced_serial varchar(128),
  actor_id uuid NOT NULL REFERENCES "User"(id),
  reason varchar(500),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX branch_sync_certificate_events_device ON branch_sync.certificate_events(organization_id,device_id,created_at DESC);
CREATE OR REPLACE FUNCTION branch_sync.no_mutate_certificate_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'branch sync certificate history is immutable'; END $$;
CREATE TRIGGER branch_sync_certificate_events_immutable BEFORE UPDATE OR DELETE ON branch_sync.certificate_events FOR EACH ROW EXECUTE FUNCTION branch_sync.no_mutate_certificate_event();
REVOKE UPDATE, DELETE, TRUNCATE ON branch_sync.certificate_events FROM PUBLIC;
COMMIT;
