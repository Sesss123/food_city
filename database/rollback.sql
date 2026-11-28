-- Only for an empty initial installation. Prefer forward compensating migrations with real data.
BEGIN;
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM "Organization") OR EXISTS (SELECT 1 FROM "Permission") THEN
  RAISE EXCEPTION 'Rollback refused: installation contains data';
 END IF;
END $$;
DROP TABLE "RolePermission", "UserRole", "Session", "Terminal", "Branch", "AuditEvent", "OutboxEvent", "InboxEvent", "User", "Role", "Permission", "Organization";
-- Prisma migration history is deliberately retained. Reinstallation requires a new database.
COMMIT;
