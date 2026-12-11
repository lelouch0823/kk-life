-- 0113_visual_search_index.sql
-- 销售端以图搜图：商品图像量化向量明细表、R2 快照指针表与零超额日配额硬熔断账本

-- 1. 商品底图向量明细表（仅存 512B Int8 量化向量与状态，供 Cron 增量组装 R2 快照）
CREATE TABLE IF NOT EXISTS product_image_embeddings (
    file_id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    content_hash TEXT NOT NULL,
    model_id TEXT NOT NULL,
    dimensions INTEGER NOT NULL DEFAULT 512,
    vector_int8 BLOB,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed', 'deleted')),
    error_message TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pie_status_updated
    ON product_image_embeddings (status, updated_at);

CREATE INDEX IF NOT EXISTS idx_pie_product_status
    ON product_image_embeddings (product_id, status);

-- 2. R2 私有二进制检索快照版本表（支持原子切换与旧快照自动回收）
CREATE TABLE IF NOT EXISTS visual_search_snapshots (
    snapshot_id TEXT PRIMARY KEY,
    r2_key TEXT NOT NULL UNIQUE,
    model_id TEXT NOT NULL,
    dimensions INTEGER NOT NULL,
    vector_count INTEGER NOT NULL DEFAULT 0,
    byte_size INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_vss_active
    ON visual_search_snapshots (is_active, created_at DESC);

-- 3. AI 视觉向量化日/月配额防超额硬熔断账本（UTC 自然日重置，fail-closed）
CREATE TABLE IF NOT EXISTS visual_search_quota (
    quota_key TEXT NOT NULL,
    scope TEXT NOT NULL,
    used_calls INTEGER NOT NULL DEFAULT 0,
    used_neurons_est INTEGER NOT NULL DEFAULT 0,
    warned_80pct INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (quota_key, scope)
);
