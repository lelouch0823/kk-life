-- 0109_variant_upstream_codes.sql
-- 商品变体多上游款号（系统款号 × 供应商款号）归一化映射表

CREATE TABLE IF NOT EXISTS variant_upstream_codes (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    variant_id TEXT NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
    system_code TEXT NOT NULL,
    supplier_code TEXT,
    system_code_norm TEXT NOT NULL,
    supplier_code_norm TEXT,
    supplier_name TEXT,
    year TEXT,
    currency TEXT DEFAULT 'CNY',
    purchase_price REAL,
    standard_price REAL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
    remark TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_vuc_active_system_code_unique
    ON variant_upstream_codes(system_code)
    WHERE status = 'active' AND TRIM(system_code) <> '';

CREATE INDEX IF NOT EXISTS idx_vuc_product_active_order
    ON variant_upstream_codes(product_id, status, is_primary DESC, year DESC, sort_order ASC);

CREATE INDEX IF NOT EXISTS idx_vuc_variant_active_order
    ON variant_upstream_codes(variant_id, status, is_primary DESC, year DESC, sort_order ASC);

CREATE INDEX IF NOT EXISTS idx_vuc_system_code_norm
    ON variant_upstream_codes(system_code_norm);

CREATE INDEX IF NOT EXISTS idx_vuc_supplier_code_norm
    ON variant_upstream_codes(supplier_code_norm)
    WHERE supplier_code_norm IS NOT NULL AND supplier_code_norm <> '';
