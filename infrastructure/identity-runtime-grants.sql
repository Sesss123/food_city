-- Apply as migration owner with an explicitly supplied, existing non-owner runtime role:
-- psql "$DATABASE_URL" -v runtime_role=retail_runtime -f infrastructure/identity-runtime-grants.sql
-- This script creates no role or password. Do not make the runtime role a superuser or table owner.
\if :{?runtime_role}
\else
  \echo 'runtime_role must be supplied explicitly'
  \quit
\endif
GRANT USAGE ON SCHEMA public,identity TO :"runtime_role";
GRANT SELECT ON public."Organization",public."Branch",public."Terminal",public."User",public."Role",public."Permission",public."RolePermission" TO :"runtime_role";
GRANT INSERT,UPDATE ON public."Terminal",public."User",public."Role",public."RolePermission" TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE ON identity.user_credentials,identity.user_role_assignments,identity.user_sessions,identity.trusted_devices,identity.mfa_credentials,identity.login_challenges,identity.password_resets,identity.approvals TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE ON identity.key_rotation_jobs TO :"runtime_role";
GRANT SELECT,INSERT ON identity.refresh_uses,identity.role_metadata TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE,DELETE ON identity.recovery_codes TO :"runtime_role";
GRANT SELECT,UPDATE ON identity.approval_policies TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE ON identity.audit_chain_heads TO :"runtime_role";
REVOKE UPDATE,DELETE,TRUNCATE ON identity.audit_records,identity.security_events,public."AuditEvent" FROM :"runtime_role";
GRANT SELECT,INSERT ON identity.audit_records,identity.security_events TO :"runtime_role";
