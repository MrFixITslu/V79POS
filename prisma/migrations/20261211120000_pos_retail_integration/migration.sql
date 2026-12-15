-- Additive retail integration only; native POS and existing webhook tables unchanged.
CREATE TABLE pos_retail_source_capture (
 tenant_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('sale','refund')),
 source_id TEXT NOT NULL,
 original_sale_id TEXT,
 occurred_at TIMESTAMPTZ NOT NULL,
 business_date DATE,
 currency TEXT NOT NULL,
 gross_minor TEXT,
 sale_basis JSONB,
 finance_state TEXT NOT NULL CHECK(finance_state IN ('queued','held','disabled')),
 finance_reason TEXT,
 marketing_state TEXT NOT NULL CHECK(marketing_state IN ('queued','held','disabled')),
 marketing_reason TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,kind,source_id)
);
CREATE INDEX pos_retail_source_original_idx ON pos_retail_source_capture(tenant_id,original_sale_id);
CREATE TABLE pos_retail_marketing_rollup (
 tenant_id TEXT NOT NULL, currency TEXT NOT NULL, business_date DATE NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0),
 sale_count INTEGER NOT NULL CHECK(sale_count>=0), refund_count INTEGER NOT NULL CHECK(refund_count>=0),
 gross_sales_minor NUMERIC(15,0) NOT NULL CHECK(gross_sales_minor>=0),
 refunds_minor NUMERIC(15,0) NOT NULL CHECK(refunds_minor>=0),
 PRIMARY KEY(tenant_id,currency,business_date)
);
CREATE TABLE pos_retail_delivery (
 id BIGSERIAL PRIMARY KEY,
 tenant_id TEXT NOT NULL,
 recipient TEXT NOT NULL CHECK(recipient IN ('ffpro-retail','marketing-retail')),
 stream_key TEXT NOT NULL, event_id TEXT NOT NULL, payload TEXT NOT NULL, sha256 TEXT NOT NULL CHECK(length(sha256)=64),
 attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 claim_token TEXT, lease_until TIMESTAMPTZ, delivered_at TIMESTAMPTZ,
 ack_signature TEXT, last_error TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,recipient,event_id)
);
CREATE INDEX pos_retail_delivery_due_idx ON pos_retail_delivery(tenant_id,recipient,next_attempt_at,id) WHERE delivered_at IS NULL;
CREATE INDEX pos_retail_delivery_stream_idx ON pos_retail_delivery(tenant_id,recipient,stream_key,id) WHERE delivered_at IS NULL;
