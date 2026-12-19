-- 0128_d1_read_performance_indexes.sql
-- 全仓 D1 读取性能优化索引与可空 is_deleted 幂等回填
-- 遵循安全原则：仅包含幂等 UPDATE 与 CREATE INDEX IF NOT EXISTS，不重建任何父表。

-- 1. 历史可空 is_deleted 幂等归零，确保后续 `is_deleted = 0` 查询完整命中复合索引
UPDATE files SET is_deleted = 0 WHERE is_deleted IS NULL;
UPDATE folders SET is_deleted = 0 WHERE is_deleted IS NULL;

-- 2. 商品与变体查询索引
CREATE INDEX IF NOT EXISTS idx_products_updated_at ON products(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_product_variants_status_image ON product_variants(status, image_id) WHERE image_id IS NOT NULL;

-- 3. 视觉搜索向量去重与待建队列索引
CREATE INDEX IF NOT EXISTS idx_pie_content_hash_model_ready ON product_image_embeddings(content_hash, model_id, dimensions) WHERE status = 'ready' AND vector_int8 IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pie_pending_priority ON product_image_embeddings(status, is_primary DESC, updated_at ASC) WHERE status IN ('pending', 'failed');

-- 4. Outbox 租约回收部分索引
CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_processing_lease ON outbox_consumer_jobs(consumer_name, leased_until) WHERE status = 'processing';
CREATE INDEX IF NOT EXISTS idx_outbox_replay_runs_created ON outbox_replay_runs(created_at DESC);

-- 5. 分类、客户、销售员与门店依赖检查索引
CREATE INDEX IF NOT EXISTS idx_categories_name ON categories(name);
CREATE INDEX IF NOT EXISTS idx_customers_created_id ON customers(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_customers_name_company ON customers(name, company) WHERE company IS NOT NULL AND company != '';
CREATE INDEX IF NOT EXISTS idx_orders_store_all ON orders(store_id);

-- 6. 空间、文件、文件夹与回收站索引
CREATE INDEX IF NOT EXISTS idx_spaces_parent_public_expires ON spaces(parent_id, is_public, expires_at);
CREATE INDEX IF NOT EXISTS idx_spaces_updated_at ON spaces(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_files_deleted_at_active ON files(is_deleted, deleted_at DESC);
CREATE INDEX IF NOT EXISTS idx_folders_deleted_at_active ON folders(is_deleted, deleted_at DESC);
CREATE INDEX IF NOT EXISTS idx_files_folder_name_active ON files(folder_id, name) WHERE is_deleted = 0;
CREATE INDEX IF NOT EXISTS idx_files_storage_key_active_order ON files(storage_key, created_at ASC, id ASC) WHERE is_deleted = 0;

-- 7. 盘点、OAuth 与订单行分配辅助索引
CREATE INDEX IF NOT EXISTS idx_stocktakes_created_id ON stocktakes(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_user_used ON oauth_authorization_codes(user_id, used);
CREATE INDEX IF NOT EXISTS idx_order_line_allocations_variant_active ON order_line_allocations(variant_id, order_line_id) WHERE status = 'active';
