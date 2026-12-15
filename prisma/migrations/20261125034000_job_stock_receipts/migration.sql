CREATE TABLE IF NOT EXISTS job_stock_receipts (
 tenant_id TEXT NOT NULL REFERENCES "Tenant"("id") ON DELETE RESTRICT,
 operation_id TEXT NOT NULL, job_id TEXT NOT NULL, approval_id TEXT NOT NULL, reservation_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
 result JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(tenant_id,operation_id)
);
