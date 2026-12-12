-- Wave 6: 门店本地现货库存账本 + 门店间调拨单 + 跨店库存可见性全局动态开关
-- 严格保护既有 B1 总账（inventory_balances）唯一写入者契约，独立生长门店现货层。

CREATE TABLE IF NOT EXISTS store_inventory_balances (
    store_id TEXT NOT NULL,
    variant_id TEXT NOT NULL,
    on_hand INTEGER NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (store_id, variant_id),
    FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE RESTRICT,
    FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_store_inv_variant_onhand
    ON store_inventory_balances(variant_id, on_hand DESC);

CREATE INDEX IF NOT EXISTS idx_store_inv_store_updated
    ON store_inventory_balances(store_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS store_inventory_transfers (
    id TEXT PRIMARY KEY,
    transfer_no TEXT NOT NULL UNIQUE,
    from_store_id TEXT NOT NULL,
    to_store_id TEXT NOT NULL,
    variant_id TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    status TEXT NOT NULL DEFAULT 'requested' CHECK (
        status IN ('requested', 'approved', 'in_transit', 'received', 'cancelled')
    ),
    note TEXT,
    requested_by TEXT,
    approved_by TEXT,
    dispatched_by TEXT,
    received_by TEXT,
    cancelled_by TEXT,
    cancel_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    dispatched_at INTEGER,
    received_at INTEGER,
    cancelled_at INTEGER,
    CHECK (from_store_id != to_store_id),
    FOREIGN KEY (from_store_id) REFERENCES stores(id) ON DELETE RESTRICT,
    FOREIGN KEY (to_store_id) REFERENCES stores(id) ON DELETE RESTRICT,
    FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_store_transfers_from_status
    ON store_inventory_transfers(from_store_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_store_transfers_to_status
    ON store_inventory_transfers(to_store_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_store_transfers_variant_created
    ON store_inventory_transfers(variant_id, created_at DESC);

-- 初始化全局跨店库存可见性动态开关（默认严格隔离：off）
INSERT OR IGNORE INTO SystemSettings ("key", "value", "category", "description", "updatedAt")
VALUES (
    'inventory.cross_store_visibility_mode',
    'off',
    'inventory',
    '跨店库存可见性模式：off(严格隔离) | availability_only(仅显示有货门店) | exact_quantity(显示精确现货件数)',
    strftime('%s', 'now')
);
