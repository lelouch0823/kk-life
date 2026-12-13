-- =============================================================================
-- Migration 0123: SOTA Security, Concurrency & Data Consistency Hardening
-- =============================================================================
-- 纯增量 DDL（零 DROP TABLE、零 CREATE TRIGGER），统一收口 Wave 1/Wave 2 所需全部 Schema 升级：
-- 1. Core / Auth / Sessions / Customers / API Keys（原子防爆破锁、OAuth 家族隔离、并发刷新宽限、客户门店归属、哈希 API Key）
-- 2. Store Inventory Ledger & Procurement / Stocktake（门店库存台账、盘点时点水位、差额 MAC 结算成本与乐观锁版本）
-- 3. Catalog / Upstream Codes / Visual Search（规范化上游码唯一索引、向量同步租约与内容指纹）
-- 4. CAS Blobs / Durable Outbox / Webhook Deliveries / Email Logs（不可变物理键墓碑锁、端点级状态机、邮件租约与围栏号）
-- 5. AI Action Sessions CAS & Atomic AI Rate Limit Buckets（强归属乐观锁与 D1 原子配额桶）

-- -----------------------------------------------------------------------------
-- 1. Core / Auth / Sessions / Customers / API Keys
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS login_lockouts (
  lock_key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  window_expires_at INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_lockouts_expires ON login_lockouts(window_expires_at);

ALTER TABLE oauth_tokens ADD COLUMN family_id TEXT;
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens(family_id);

ALTER TABLE user_sessions ADD COLUMN replaced_by_session_id TEXT;
ALTER TABLE sales_sessions ADD COLUMN replaced_by_session_id TEXT;

ALTER TABLE customers ADD COLUMN primary_store_id TEXT;
CREATE INDEX IF NOT EXISTS idx_customers_primary_store ON customers(primary_store_id);

ALTER TABLE customer_communications ADD COLUMN store_id TEXT;
CREATE INDEX IF NOT EXISTS idx_customer_communications_store ON customer_communications(store_id);

ALTER TABLE api_keys ADD COLUMN key_hash TEXT;
ALTER TABLE api_keys ADD COLUMN scope_type TEXT NOT NULL DEFAULT 'global';
ALTER TABLE api_keys ADD COLUMN scope_id TEXT NOT NULL DEFAULT '*';
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_key_hash
  ON api_keys(key_hash)
  WHERE key_hash IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 2. Store Inventory Ledger & Procurement / Stocktake
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS store_inventory_ledger (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id),
  variant_id TEXT NOT NULL REFERENCES product_variants(id),
  event_type TEXT NOT NULL CHECK(event_type IN (
    'manual_set',
    'manual_delta',
    'transfer_dispatch',
    'transfer_receive',
    'transfer_cancel_restock'
  )),
  quantity_delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  reference_type TEXT,
  reference_id TEXT,
  actor_id TEXT,
  note TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_store_inventory_ledger_store_variant_created
  ON store_inventory_ledger(store_id, variant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_store_inventory_ledger_ref
  ON store_inventory_ledger(reference_type, reference_id);

ALTER TABLE stocktake_items ADD COLUMN counted_at INTEGER;
ALTER TABLE purchase_order_items ADD COLUMN settled_landed_cost REAL;
ALTER TABLE purchase_orders ADD COLUMN cost_allocation_version INTEGER NOT NULL DEFAULT 0;

-- -----------------------------------------------------------------------------
-- 3. Catalog / Upstream Codes / Visual Search
-- -----------------------------------------------------------------------------
UPDATE variant_upstream_codes
SET status = 'archived'
WHERE status = 'active'
  AND TRIM(system_code_norm) <> ''
  AND id NOT IN (
    SELECT MIN(id)
    FROM variant_upstream_codes
    WHERE status = 'active' AND TRIM(system_code_norm) <> ''
    GROUP BY system_code_norm
  );

DROP INDEX IF EXISTS idx_vuc_system_code_norm_active;
CREATE UNIQUE INDEX IF NOT EXISTS idx_vuc_system_code_norm_active
  ON variant_upstream_codes(system_code_norm)
  WHERE status = 'active' AND TRIM(system_code_norm) <> '';

ALTER TABLE product_image_embeddings ADD COLUMN leased_by TEXT;
ALTER TABLE product_image_embeddings ADD COLUMN lease_until INTEGER;
ALTER TABLE visual_search_snapshots ADD COLUMN content_fingerprint TEXT;

-- -----------------------------------------------------------------------------
-- 4. CAS Blobs / Durable Outbox / Webhook Deliveries / Email Logs
-- -----------------------------------------------------------------------------
ALTER TABLE blobs ADD COLUMN storage_key TEXT;
ALTER TABLE blobs ADD COLUMN gc_state TEXT NOT NULL DEFAULT 'active';
ALTER TABLE blobs ADD COLUMN gc_lease_until INTEGER;
ALTER TABLE blobs ADD COLUMN gc_token TEXT;

UPDATE blobs SET storage_key = content_hash WHERE storage_key IS NULL;
UPDATE blobs
SET gc_state = 'pending_gc'
WHERE ref_count <= 0 AND gc_eligible_at IS NOT NULL AND gc_state = 'active';

CREATE INDEX IF NOT EXISTS idx_blobs_gc_state_eligible
  ON blobs(gc_state, gc_eligible_at)
  WHERE gc_state != 'active';

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  event_id TEXT NOT NULL,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  delivery_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN (
    'pending',
    'in_flight',
    'retry_wait',
    'delivered',
    'terminal_failed',
    'dead_letter'
  )),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  leased_by TEXT,
  leased_until INTEGER,
  next_retry_at INTEGER,
  last_status_code INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, webhook_id)
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status_retry
  ON webhook_deliveries(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_delivery_key
  ON webhook_deliveries(webhook_id, delivery_key);

ALTER TABLE email_delivery_logs ADD COLUMN leased_until INTEGER;
ALTER TABLE email_delivery_logs ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE email_delivery_logs ADD COLUMN last_error TEXT;
ALTER TABLE email_delivery_logs ADD COLUMN updated_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_email_delivery_logs_created_at
  ON email_delivery_logs(created_at);

ALTER TABLE outbox_consumer_jobs ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0;

-- -----------------------------------------------------------------------------
-- 5. AI Action Sessions CAS & Atomic AI Rate Limit Buckets
-- -----------------------------------------------------------------------------
ALTER TABLE ai_action_sessions ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE ai_action_sessions ADD COLUMN lease_until INTEGER;
ALTER TABLE ai_action_sessions ADD COLUMN idempotency_key TEXT;
ALTER TABLE ai_action_sessions ADD COLUMN actor_scope_hash TEXT;
ALTER TABLE ai_action_sessions ADD COLUMN effect_status TEXT NOT NULL DEFAULT 'none';
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_action_sessions_idempotency_key
  ON ai_action_sessions(idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS ai_rate_limit_buckets (
  identity TEXT NOT NULL,
  bucket_type TEXT NOT NULL CHECK(bucket_type IN ('rpm', 'tpd', 'image_rpm')),
  bucket_key TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (identity, bucket_type, bucket_key)
);
CREATE INDEX IF NOT EXISTS idx_ai_rate_limit_buckets_expires
  ON ai_rate_limit_buckets(expires_at);
