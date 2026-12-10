-- Additive incident evidence and compensation receipt, no historical rewrite.
CREATE TABLE "OfflineRecoveryIncident" (
 "id" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "leaseId" TEXT NOT NULL REFERENCES "OfflineRegisterLease"("id") ON DELETE RESTRICT,
 "deviceId" TEXT NOT NULL REFERENCES "Device"("id") ON DELETE RESTRICT,
 "registerSessionId" TEXT NOT NULL REFERENCES "RegisterSession"("id") ON DELETE RESTRICT,
 "proposedBy" TEXT NOT NULL, "evidence" JSONB NOT NULL, "fingerprint" TEXT NOT NULL,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "resolvedAt" TIMESTAMP(3), "resolvedBy" TEXT,
 "founderApprovalId" TEXT UNIQUE, "result" JSONB,
 CONSTRAINT "OfflineRecoveryIncident_resolved_check" CHECK (("resolvedAt" IS NULL AND "resolvedBy" IS NULL AND "founderApprovalId" IS NULL AND "result" IS NULL) OR ("resolvedAt" IS NOT NULL AND "resolvedBy" IS NOT NULL AND "founderApprovalId" IS NOT NULL AND "result" IS NOT NULL))
);
CREATE UNIQUE INDEX "OfflineRecoveryIncident_tenantId_leaseId_fingerprint_key" ON "OfflineRecoveryIncident"("tenantId","leaseId","fingerprint");
CREATE INDEX "OfflineRecoveryIncident_tenantId_leaseId_resolvedAt_idx" ON "OfflineRecoveryIncident"("tenantId","leaseId","resolvedAt");
