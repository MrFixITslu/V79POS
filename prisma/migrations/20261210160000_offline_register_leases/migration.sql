-- Additive: no historical cash sales or register sessions are rewritten.
CREATE TABLE "OfflineRegisterLease" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "registerSessionId" TEXT NOT NULL REFERENCES "RegisterSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "deviceId" TEXT NOT NULL REFERENCES "Device"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "catalogRevision" INTEGER NOT NULL,
  "issuedBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reconciledAt" TIMESTAMP(3),
  "reconciledBy" TEXT,
  CONSTRAINT "OfflineRegisterLease_tenantId_catalogRevision_fkey" FOREIGN KEY ("tenantId","catalogRevision") REFERENCES "CatalogRevision"("tenantId","revision") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "OfflineRegisterLease_reconciliation_check" CHECK (("reconciledAt" IS NULL) = ("reconciledBy" IS NULL))
);
CREATE UNIQUE INDEX "OfflineRegisterLease_tenantId_catalogRevision_key" ON "OfflineRegisterLease"("tenantId","catalogRevision");
CREATE INDEX "OfflineRegisterLease_tenantId_registerSessionId_reconciledAt_idx" ON "OfflineRegisterLease"("tenantId","registerSessionId","reconciledAt");
CREATE INDEX "OfflineRegisterLease_tenantId_deviceId_reconciledAt_idx" ON "OfflineRegisterLease"("tenantId","deviceId","reconciledAt");
CREATE UNIQUE INDEX "OfflineRegisterLease_one_active_device_session" ON "OfflineRegisterLease"("tenantId","registerSessionId","deviceId") WHERE "reconciledAt" IS NULL;
