-- Migration number: 0115   2026-12-12
-- 数据库审查治理：关键缺失索引、排序/部分唯一索引修复、冗余前缀索引清理、视图归档过滤与邮件去重表
-- 说明：本迁移仅包含幂等 DDL / 幂等状态收敛，严禁混写非幂等 ALTER TABLE 或 CREATE TRIGGER

-- ===========================================================================
-- 1. 关键查询与热路径索引
-- ===========================================================================

-- /file/:id 按 storage_key + is_deleted 精准定位活跃副本（消除全表扫描）
CREATE INDEX IF NOT EXISTS idx_files_storage_key_deleted
  ON files(storage_key, is_deleted);

-- 销售端订单列表排序索引：补充最左前导列 salesperson_id（与 functions/lib/db/order-sort-sql.js 保持一致）
DROP INDEX IF EXISTS idx_orders_sales_list_sort;
CREATE INDEX IF NOT EXISTS idx_orders_sales_list_sort ON orders(
  salesperson_id,
  unread_by_sales DESC,
  CASE status
    WHEN 'pending' THEN 1
    WHEN 'production' THEN 2
    WHEN 'shipping' THEN 3
    WHEN 'confirmed' THEN 4
    WHEN 'arrived' THEN 5
    WHEN 'fulfilled' THEN 6
    WHEN 'delivered' THEN 6
    WHEN 'rejected' THEN 7
    WHEN 'void' THEN 99
    ELSE 50
  END,
  created_at DESC
) WHERE archived_at IS NULL;

-- 文件夹同级同名唯一约束放宽为活跃目录部分唯一索引，允许回收站中存在历史同名目录
DROP INDEX IF EXISTS idx_folders_parent_name;
CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_parent_name
  ON folders(ifnull(parent_id, 'root'), name)
  WHERE is_deleted = 0;

-- Outbox 消费者任务与保留期清理索引
CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_event_id
  ON outbox_consumer_jobs(event_id);

CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_status_available
  ON outbox_consumer_jobs(status, available_at);

CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_status_processed
  ON outbox_consumer_jobs(status, processed_at);

CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_status_updated
  ON outbox_consumer_jobs(status, updated_at);

-- AI 遥测按时间保留期清理索引
CREATE INDEX IF NOT EXISTS idx_ai_request_spans_created_at
  ON ai_request_spans(created_at);

CREATE INDEX IF NOT EXISTS idx_ai_request_traces_created_at
  ON ai_request_traces(created_at);

-- 运营、审计、销售检索与会话/CAS 延迟 GC 索引
CREATE INDEX IF NOT EXISTS idx_webhook_logs_event_id
  ON webhook_logs(event_id);

CREATE INDEX IF NOT EXISTS idx_audit_logs_action
  ON audit_logs(action);

CREATE INDEX IF NOT EXISTS idx_salespersons_phone_active
  ON salespersons(phone, is_active);

CREATE INDEX IF NOT EXISTS idx_salespersons_name_active
  ON salespersons(name, is_active);

CREATE INDEX IF NOT EXISTS idx_sales_sessions_revoked_at
  ON sales_sessions(revoked_at)
  WHERE revoked_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_blobs_gc_eligible
  ON blobs(gc_eligible_at)
  WHERE gc_eligible_at IS NOT NULL;

-- ===========================================================================
-- 2. 6 个缺失外键列索引（消除父表删除时的子表全表扫描）
-- ===========================================================================

CREATE INDEX IF NOT EXISTS idx_file_tags_tag_id
  ON file_tags(tag_id);

CREATE INDEX IF NOT EXISTS idx_oauth_authorization_codes_client_id
  ON oauth_authorization_codes(client_id);

CREATE INDEX IF NOT EXISTS idx_order_line_allocations_inventory_event_id
  ON order_line_allocations(inventory_event_id);

CREATE INDEX IF NOT EXISTS idx_order_lines_product_id
  ON order_lines(product_id);

CREATE INDEX IF NOT EXISTS idx_orders_main_image_id
  ON orders(main_image_id);

CREATE INDEX IF NOT EXISTS idx_purchase_receipts_product_id
  ON purchase_receipts(product_id);

-- ===========================================================================
-- 3. 视觉搜图单激活快照约束 & 上游规范化码活跃查询索引
-- ===========================================================================

-- 先幂等收敛存量 visual_search_snapshots，仅保留最新一条 is_active = 1
UPDATE visual_search_snapshots
SET is_active = 0
WHERE is_active = 1
  AND snapshot_id NOT IN (
    SELECT snapshot_id
    FROM visual_search_snapshots
    WHERE is_active = 1
    ORDER BY created_at DESC, snapshot_id DESC
    LIMIT 1
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_visual_search_snapshots_single_active
  ON visual_search_snapshots(is_active)
  WHERE is_active = 1;

-- 暂建非唯一索引以避免存量大小写/空格重复阻塞远端迁移；
-- 生产核查零冲突后可升级为 UNIQUE INDEX：
-- SELECT system_code_norm, COUNT(*) FROM variant_upstream_codes
-- WHERE status = 'active' AND TRIM(system_code_norm) <> ''
-- GROUP BY system_code_norm HAVING COUNT(*) > 1;
CREATE INDEX IF NOT EXISTS idx_vuc_system_code_norm_active
  ON variant_upstream_codes(system_code_norm)
  WHERE status = 'active';

-- ===========================================================================
-- 4. 清理 16 个经 PRAGMA index_list/index_xinfo 实证被严格前缀覆盖的冗余索引
-- ===========================================================================

-- 1) 被 PK(album_id, file_id) 覆盖
DROP INDEX IF EXISTS idx_album_files_album;
-- 2) 被 idx_files_original_hash_deleted(original_hash, is_deleted) 覆盖
DROP INDEX IF EXISTS idx_files_original_hash;
-- 3) 被 idx_files_folder_deleted_created(folder_id, is_deleted, created_at DESC) 覆盖
DROP INDEX IF EXISTS idx_files_folder;
-- 4) 被 idx_folders_deleted_name(is_deleted, name) 覆盖
DROP INDEX IF EXISTS idx_folders_is_deleted;
-- 5) 被 idx_folders_parent_deleted_created(parent_id, is_deleted, created_at DESC) 覆盖
DROP INDEX IF EXISTS idx_folders_parent;
-- 6) 被 UNIQUE(order_id, file_id) 覆盖
DROP INDEX IF EXISTS idx_order_files_order;
-- 7) 被 idx_order_lines_variant_status_created(variant_id, display_status, created_at ASC) 覆盖
DROP INDEX IF EXISTS idx_order_lines_variant_id;
-- 8) 被 idx_order_lines_order_created(order_id, created_at ASC) 覆盖
DROP INDEX IF EXISTS idx_order_lines_order_id;
-- 9) 被 idx_orders_status_created(status, created_at DESC) 覆盖（非部分索引）
DROP INDEX IF EXISTS idx_orders_status;
-- 10) 被 idx_orders_salesperson_created(salesperson_id, created_at DESC) 及
--     idx_orders_salesperson_status_created 覆盖（均为非部分索引，含已归档订单查询）
DROP INDEX IF EXISTS idx_orders_salesperson;
-- 11) 被 PK(product_id, category_id) 覆盖
DROP INDEX IF EXISTS idx_product_categories_product;
-- 12) 被 idx_product_dimension_values_dimension_status(dimension_id, status) 覆盖
DROP INDEX IF EXISTS idx_product_dimension_values_dimension;
-- 13) 被 idx_product_dimensions_product_status(product_id, status) 覆盖
DROP INDEX IF EXISTS idx_product_dimensions_product;
-- 14) 被 idx_space_access_logs_space_time(space_id, accessed_at DESC) 覆盖
DROP INDEX IF EXISTS idx_space_access_logs_space;
-- 15) 被 idx_space_files_space_section_sort(space_id, section, sort_order) 与 UNIQUE(space_id, file_id) 覆盖
DROP INDEX IF EXISTS idx_space_files_space;
-- 16) 被 idx_variant_images_primary(variant_id, is_primary, sort_order) 与 UNIQUE(variant_id, ...) 覆盖
DROP INDEX IF EXISTS idx_variant_images_variant;

-- ===========================================================================
-- 5. 修复 customer_order_stats 视图归档过滤 & 新建邮件投递去重表
-- ===========================================================================

DROP VIEW IF EXISTS customer_order_stats;
CREATE VIEW IF NOT EXISTS customer_order_stats AS
SELECT
  c.id AS customer_id,
  COUNT(o.id) AS order_count,
  MIN(o.created_at) AS first_order_at,
  MAX(o.created_at) AS last_order_at
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id AND o.archived_at IS NULL
GROUP BY c.id;

CREATE TABLE IF NOT EXISTS email_delivery_logs (
  event_id TEXT PRIMARY KEY,
  recipient TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
