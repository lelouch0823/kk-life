-- ===========================================================================
-- 0121_sales_favorites.sql
-- 销售端商品收藏（按销售账号跨设备 D1 持久化）
-- ===========================================================================

CREATE TABLE IF NOT EXISTS sales_favorites (
    id TEXT PRIMARY KEY,
    salesperson_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (salesperson_id) REFERENCES salespersons(id) ON DELETE CASCADE,
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
    UNIQUE(salesperson_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_sales_favorites_salesperson_created
    ON sales_favorites(salesperson_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sales_favorites_product
    ON sales_favorites(product_id);
