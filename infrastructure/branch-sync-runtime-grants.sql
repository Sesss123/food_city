-- Apply as migration owner with an explicitly supplied existing API runtime role:
-- psql "$DATABASE_URL" -v runtime_role=retail_runtime -f infrastructure/branch-sync-runtime-grants.sql
-- This grants only the operations used by the API; conflict history remains append-only.
\if :{?runtime_role}
\else
  \echo 'runtime_role must be supplied explicitly'
  \quit
\endif
GRANT USAGE ON SCHEMA branch_sync TO :"runtime_role";
GRANT SELECT,INSERT,UPDATE ON branch_sync.offline_conflicts TO :"runtime_role";
GRANT SELECT,INSERT ON branch_sync.offline_conflict_events TO :"runtime_role";
REVOKE UPDATE,DELETE,TRUNCATE ON branch_sync.offline_conflict_events FROM :"runtime_role";
