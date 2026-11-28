BEGIN;
CREATE SCHEMA identity;
CREATE UNIQUE INDEX user_normalized_email ON public."User"("organizationId",lower(email));
CREATE UNIQUE INDEX "Terminal_id_organizationId_branchId_key" ON public."Terminal"(id,"organizationId","branchId");
CREATE UNIQUE INDEX "Terminal_id_organizationId_key" ON public."Terminal"(id,"organizationId");
-- Legacy bearer sessions cannot be upgraded into cookie sessions without reauthentication.
UPDATE public."Session" SET "revokedAt"=now() WHERE "revokedAt" IS NULL;
CREATE TABLE identity.user_credentials (
 user_id uuid PRIMARY KEY, organization_id uuid NOT NULL, password_hash text NOT NULL,
 password_changed_at timestamptz NOT NULL DEFAULT now(), failed_attempts integer NOT NULL DEFAULT 0 CHECK(failed_attempts>=0),
 locked_until timestamptz, FOREIGN KEY(user_id,organization_id) REFERENCES public."User"(id,"organizationId") ON DELETE RESTRICT
);
CREATE TABLE identity.role_metadata (
 role_id uuid PRIMARY KEY REFERENCES public."Role"(id) ON DELETE RESTRICT,
 display_name varchar(100) NOT NULL, system_role boolean NOT NULL DEFAULT false, require_mfa boolean NOT NULL DEFAULT true
);
CREATE TABLE identity.user_role_assignments (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, user_id uuid NOT NULL, role_id uuid NOT NULL,
 branch_id uuid, expires_at timestamptz, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(user_id,organization_id) REFERENCES public."User"(id,"organizationId") ON DELETE RESTRICT,
 FOREIGN KEY(role_id,organization_id) REFERENCES public."Role"(id,"organizationId") ON DELETE RESTRICT,
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId") ON DELETE RESTRICT,
 UNIQUE NULLS NOT DISTINCT(user_id,role_id,branch_id)
);
CREATE INDEX assignments_scope ON identity.user_role_assignments(organization_id,user_id,branch_id) WHERE revoked_at IS NULL;
INSERT INTO identity.user_role_assignments(id,organization_id,user_id,role_id)
 SELECT gen_random_uuid(),"organizationId","userId","roleId" FROM public."UserRole";
CREATE TABLE identity.trusted_devices (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES public."Organization"(id), owner_id uuid NOT NULL,
 branch_id uuid, terminal_id uuid, name varchar(100) NOT NULL, kind varchar(16) NOT NULL CHECK(kind IN ('browser','terminal')), paired_at timestamptz,
 token_hash char(64) NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz,
 UNIQUE(id,organization_id),
 FOREIGN KEY(owner_id,organization_id) REFERENCES public."User"(id,"organizationId"),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(terminal_id,organization_id,branch_id) REFERENCES public."Terminal"(id,"organizationId","branchId"),
 CHECK ((kind='browser' AND terminal_id IS NULL) OR (kind='terminal' AND terminal_id IS NOT NULL AND branch_id IS NOT NULL))
);
CREATE INDEX device_owner ON identity.trusted_devices(organization_id,owner_id);
CREATE UNIQUE INDEX active_terminal_device ON identity.trusted_devices(terminal_id) WHERE revoked_at IS NULL AND terminal_id IS NOT NULL;
CREATE TABLE identity.user_sessions (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, user_id uuid NOT NULL, device_id uuid NOT NULL,
 branch_id uuid, terminal_id uuid, access_hash char(64) NOT NULL UNIQUE, refresh_hash char(64) NOT NULL UNIQUE,
 csrf_hash char(64) NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, access_expires_at timestamptz NOT NULL, revoked_at timestamptz,
 mfa_verified boolean NOT NULL DEFAULT false, step_up_at timestamptz,
 FOREIGN KEY(user_id,organization_id) REFERENCES public."User"(id,"organizationId"),
 FOREIGN KEY(device_id,organization_id) REFERENCES identity.trusted_devices(id,organization_id),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(terminal_id,organization_id,branch_id) REFERENCES public."Terminal"(id,"organizationId","branchId")
);
CREATE INDEX session_owner ON identity.user_sessions(organization_id,user_id,created_at);
CREATE INDEX session_expiry ON identity.user_sessions(expires_at);
CREATE TABLE identity.refresh_uses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token_hash char(64) NOT NULL UNIQUE, session_id uuid NOT NULL REFERENCES identity.user_sessions(id), used_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE identity.mfa_credentials (
 user_id uuid PRIMARY KEY, organization_id uuid NOT NULL, encrypted_secret text NOT NULL, enabled_at timestamptz,
 last_counter bigint NOT NULL DEFAULT -1, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(user_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE TABLE identity.recovery_codes (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES identity.mfa_credentials(user_id), code_hash char(64) NOT NULL UNIQUE,
 consumed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE identity.login_challenges (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, user_id uuid NOT NULL, token_hash char(64) NOT NULL UNIQUE,
 branch_id uuid, device_id uuid, device_name varchar(100) NOT NULL, password_version timestamptz NOT NULL,
 expires_at timestamptz NOT NULL, consumed_at timestamptz, attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 FOREIGN KEY(user_id,organization_id) REFERENCES public."User"(id,"organizationId"),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(device_id,organization_id) REFERENCES identity.trusted_devices(id,organization_id)
);
CREATE TABLE identity.password_resets (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, user_id uuid NOT NULL, token_hash char(64) NOT NULL UNIQUE,
 expires_at timestamptz NOT NULL, consumed_at timestamptz, attempts integer NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(user_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE INDEX reset_expiry ON identity.password_resets(expires_at);
CREATE TABLE identity.approval_policies (
 organization_id uuid NOT NULL REFERENCES public."Organization"(id), action varchar(100) NOT NULL,
 threshold numeric(19,4) NOT NULL DEFAULT 0 CHECK(threshold>=0), ttl_seconds integer NOT NULL DEFAULT 300 CHECK(ttl_seconds BETWEEN 30 AND 600),
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), UNIQUE(organization_id,action)
);
CREATE TABLE identity.approvals (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, branch_id uuid, requester_id uuid NOT NULL, requester_session_id uuid NOT NULL REFERENCES identity.user_sessions(id),
 action varchar(100) NOT NULL, target_id uuid NOT NULL, payload_hash char(64) NOT NULL, payload jsonb NOT NULL, amount numeric(19,4) NOT NULL DEFAULT 0 CHECK(amount>=0),
 approver_id uuid, approver_session_id uuid REFERENCES identity.user_sessions(id), status varchar(16) NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','denied','consumed')),
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, consumed_at timestamptz,
 FOREIGN KEY(requester_id,organization_id) REFERENCES public."User"(id,"organizationId"),
 FOREIGN KEY(approver_id,organization_id) REFERENCES public."User"(id,"organizationId"),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 CHECK(approver_id IS NULL OR approver_id<>requester_id)
);
CREATE INDEX approval_scope ON identity.approvals(organization_id,branch_id,status,expires_at);
CREATE TABLE identity.audit_chain_heads (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scope text NOT NULL UNIQUE, sequence bigint NOT NULL DEFAULT 0, hash char(64) NOT NULL);
CREATE TABLE identity.audit_records (
 id uuid PRIMARY KEY, scope text NOT NULL REFERENCES identity.audit_chain_heads(scope), sequence bigint NOT NULL,
 organization_id uuid REFERENCES public."Organization"(id), actor_id uuid, branch_id uuid, terminal_id uuid,
 action varchar(128) NOT NULL, target_type varchar(64) NOT NULL, target_id varchar(128) NOT NULL,
 occurred_at timestamptz NOT NULL, request_id varchar(64) NOT NULL, approval_id uuid REFERENCES identity.approvals(id),
 metadata jsonb NOT NULL, previous_hash char(64) NOT NULL, hash char(64) NOT NULL,
 UNIQUE(scope,sequence), FOREIGN KEY(actor_id,organization_id) REFERENCES public."User"(id,"organizationId"),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(terminal_id,organization_id,branch_id) REFERENCES public."Terminal"(id,"organizationId","branchId"),
 CHECK(actor_id IS NULL OR organization_id IS NOT NULL)
);
CREATE INDEX audit_scope_time ON identity.audit_records(organization_id,occurred_at);
CREATE TABLE identity.security_events (
 id uuid PRIMARY KEY REFERENCES identity.audit_records(id), organization_id uuid REFERENCES public."Organization"(id),
 event_type varchar(128) NOT NULL, occurred_at timestamptz NOT NULL
);
CREATE INDEX security_event_scope ON identity.security_events(organization_id,occurred_at);
CREATE FUNCTION identity.reject_audit_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Audit records are append-only'; END $$;
CREATE TRIGGER audit_no_modify BEFORE UPDATE OR DELETE ON identity.audit_records FOR EACH ROW EXECUTE FUNCTION identity.reject_audit_change();
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON identity.audit_records FOR EACH STATEMENT EXECUTE FUNCTION identity.reject_audit_change();
CREATE TRIGGER security_no_modify BEFORE UPDATE OR DELETE ON identity.security_events FOR EACH ROW EXECUTE FUNCTION identity.reject_audit_change();
CREATE TRIGGER security_no_truncate BEFORE TRUNCATE ON identity.security_events FOR EACH STATEMENT EXECUTE FUNCTION identity.reject_audit_change();
CREATE TRIGGER legacy_audit_no_modify BEFORE UPDATE OR DELETE ON public."AuditEvent" FOR EACH ROW EXECUTE FUNCTION identity.reject_audit_change();
REVOKE UPDATE,DELETE,TRUNCATE ON identity.audit_records,identity.security_events,public."AuditEvent" FROM PUBLIC;
COMMIT;
