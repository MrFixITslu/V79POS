-- No change to existing leases: all new columns are nullable.
ALTER TABLE "OfflineRegisterLease" ADD COLUMN "coldPublicKey" TEXT, ADD COLUMN "coldGrant" TEXT, ADD COLUMN "coldGrantDigest" TEXT, ADD COLUMN "coldExpiresAt" TIMESTAMP(3);
ALTER TABLE "OfflineRegisterLease" ADD CONSTRAINT "OfflineRegisterLease_cold_complete" CHECK (
 ("coldPublicKey" IS NULL AND "coldGrant" IS NULL AND "coldGrantDigest" IS NULL AND "coldExpiresAt" IS NULL) OR
 ("coldPublicKey" IS NOT NULL AND "coldGrant" IS NOT NULL AND "coldGrantDigest" IS NOT NULL AND "coldExpiresAt" IS NOT NULL));
