BEGIN;
BEGIN;
CREATE TABLE "Organization" (
 "id" UUID NOT NULL, "code" VARCHAR(32) NOT NULL, "name" VARCHAR(200) NOT NULL,
 "currency" CHAR(3) NOT NULL DEFAULT 'LKR',
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" TIMESTAMPTZ(3) NOT NULL,
 CONSTRAINT "Organization_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Branch" (
 "id" UUID NOT NULL, "organizationId" UUID NOT NULL, "code" VARCHAR(32) NOT NULL,
 "name" VARCHAR(200) NOT NULL, "timezone" VARCHAR(64) NOT NULL DEFAULT 'Asia/Colombo',
 "active" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" TIMESTAMPTZ(3) NOT NULL, CONSTRAINT "Branch_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Terminal" (
 "id" UUID NOT NULL, "organizationId" UUID NOT NULL, "branchId" UUID NOT NULL,
 "code" VARCHAR(32) NOT NULL, "active" BOOLEAN NOT NULL DEFAULT true,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ(3) NOT NULL,
 CONSTRAINT "Terminal_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "User" (
 "id" UUID NOT NULL, "organizationId" UUID NOT NULL, "email" VARCHAR(254) NOT NULL,
 "displayName" VARCHAR(200) NOT NULL, "active" BOOLEAN NOT NULL DEFAULT true,
 "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ(3) NOT NULL,
 CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Role" (
 "id" UUID NOT NULL, "organizationId" UUID NOT NULL, "code" VARCHAR(64) NOT NULL,
 CONSTRAINT "Role_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "Permission" (
 "id" UUID NOT NULL, "code" VARCHAR(128) NOT NULL, CONSTRAINT "Permission_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "UserRole" (
 "organizationId" UUID NOT NULL, "userId" UUID NOT NULL, "roleId" UUID NOT NULL,
 CONSTRAINT "UserRole_pkey" PRIMARY KEY ("userId", "roleId")
);
CREATE TABLE "RolePermission" (
 "roleId" UUID NOT NULL, "permissionId" UUID NOT NULL,
 CONSTRAINT "RolePermission_pkey" PRIMARY KEY ("roleId", "permissionId")
);
CREATE TABLE "Session" (
 "id" UUID NOT NULL, "organizationId" UUID NOT NULL, "userId" UUID NOT NULL,
 "tokenHash" CHAR(64) NOT NULL, "expiresAt" TIMESTAMPTZ(3) NOT NULL,
 "revokedAt" TIMESTAMPTZ(3), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "OutboxEvent" (
 "id" UUID NOT NULL, "organizationId" UUID NOT NULL, "type" VARCHAR(128) NOT NULL,
 "version" INTEGER NOT NULL DEFAULT 1, "payload" JSONB NOT NULL,
 "occurredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "publishedAt" TIMESTAMPTZ(3),
 "attempts" INTEGER NOT NULL DEFAULT 0, CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "InboxEvent" (
 "id" UUID NOT NULL, "organizationId" UUID NOT NULL, "eventId" UUID NOT NULL,
 "consumer" VARCHAR(128) NOT NULL, "processedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "InboxEvent_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "AuditEvent" (
 "id" UUID NOT NULL, "organizationId" UUID NOT NULL, "actorId" UUID NOT NULL,
 "action" VARCHAR(128) NOT NULL, "entityId" VARCHAR(128) NOT NULL,
 "correlationId" VARCHAR(64) NOT NULL, "occurredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "AuditEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Organization_code_key" ON "Organization"("code");
CREATE UNIQUE INDEX "Branch_organizationId_code_key" ON "Branch"("organizationId", "code");
CREATE UNIQUE INDEX "Branch_id_organizationId_key" ON "Branch"("id", "organizationId");
CREATE UNIQUE INDEX "Terminal_branchId_code_key" ON "Terminal"("branchId", "code");
CREATE INDEX "Terminal_organizationId_idx" ON "Terminal"("organizationId");
CREATE UNIQUE INDEX "User_organizationId_email_key" ON "User"("organizationId", "email");
CREATE UNIQUE INDEX "User_id_organizationId_key" ON "User"("id", "organizationId");
CREATE UNIQUE INDEX "Role_organizationId_code_key" ON "Role"("organizationId", "code");
CREATE UNIQUE INDEX "Role_id_organizationId_key" ON "Role"("id", "organizationId");
CREATE UNIQUE INDEX "Permission_code_key" ON "Permission"("code");
CREATE INDEX "UserRole_roleId_organizationId_idx" ON "UserRole"("roleId", "organizationId");
CREATE INDEX "RolePermission_permissionId_idx" ON "RolePermission"("permissionId");
CREATE UNIQUE INDEX "Session_tokenHash_key" ON "Session"("tokenHash");
CREATE INDEX "Session_userId_organizationId_idx" ON "Session"("userId", "organizationId");
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");
CREATE INDEX "OutboxEvent_publishedAt_occurredAt_idx" ON "OutboxEvent"("publishedAt", "occurredAt");
CREATE INDEX "OutboxEvent_organizationId_occurredAt_idx" ON "OutboxEvent"("organizationId", "occurredAt");
CREATE UNIQUE INDEX "InboxEvent_organizationId_eventId_consumer_key" ON "InboxEvent"("organizationId", "eventId", "consumer");
CREATE INDEX "AuditEvent_organizationId_occurredAt_idx" ON "AuditEvent"("organizationId", "occurredAt");
CREATE INDEX "AuditEvent_actorId_idx" ON "AuditEvent"("actorId");
ALTER TABLE "Branch" ADD CONSTRAINT "Branch_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Terminal" ADD CONSTRAINT "Terminal_branchId_organizationId_fkey" FOREIGN KEY ("branchId", "organizationId") REFERENCES "Branch"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "User" ADD CONSTRAINT "User_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Role" ADD CONSTRAINT "Role_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "UserRole" ADD CONSTRAINT "UserRole_userId_organizationId_fkey" FOREIGN KEY ("userId", "organizationId") REFERENCES "User"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "UserRole" ADD CONSTRAINT "UserRole_roleId_organizationId_fkey" FOREIGN KEY ("roleId", "organizationId") REFERENCES "Role"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RolePermission" ADD CONSTRAINT "RolePermission_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RolePermission" ADD CONSTRAINT "RolePermission_permissionId_fkey" FOREIGN KEY ("permissionId") REFERENCES "Permission"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Session" ADD CONSTRAINT "Session_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Session" ADD CONSTRAINT "Session_userId_organizationId_fkey" FOREIGN KEY ("userId", "organizationId") REFERENCES "User"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "OutboxEvent" ADD CONSTRAINT "OutboxEvent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InboxEvent" ADD CONSTRAINT "InboxEvent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AuditEvent" ADD CONSTRAINT "AuditEvent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AuditEvent" ADD CONSTRAINT "AuditEvent_actorId_organizationId_fkey" FOREIGN KEY ("actorId", "organizationId") REFERENCES "User"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;
COMMIT;
COMMIT;
