-- ===========================================================================
-- 0130_d1_index_and_soft_delete_hardening.sql
-- ===========================================================================
-- 目标：
-- 1. 重建 idx_pie_pending_priority 为 (is_primary DESC, updated_at ASC) WHERE status IN ('pending', 'failed')，
--    配合 VisualSearchService._claimPendingBatch 显式外层谓词消除 TEMP B-TREE；
-- 2. 删除被 0128 复合索引完全覆盖的 2 个前缀冗余索引：idx_files_is_deleted、idx_spaces_parent；
-- 3. 新增活跃文件按时间分页覆盖部分索引 idx_files_active_created；
-- 4. 为 outbox_consumer_jobs 认领与租约回收索引补齐尾列 created_at，消除高频 claimJobs 全部分支 TEMP B-TREE；
-- 5. 遵循“严禁重建父表”红线，采用幂等空值清洗 + BEFORE INSERT/UPDATE 触发器杜绝 files/folders.is_deleted 写入 NULL。
-- 注：严格不混写 ALTER TABLE，与迁移门禁完全合规。
-- ===========================================================================

-- 1. 重建视觉检索待编码队列优先部分索引（移除首列 status，使排序列 (is_primary DESC, updated_at ASC) 直接按索引顺序读）
DROP INDEX IF EXISTS idx_pie_pending_priority;
CREATE INDEX IF NOT EXISTS idx_pie_pending_priority
  ON product_image_embeddings(is_primary DESC, updated_at ASC)
  WHERE status IN ('pending', 'failed');

-- 2. 删除前缀冗余索引（已被 idx_files_deleted_at_active(is_deleted, deleted_at DESC)
--    与 idx_spaces_parent_public_expires(parent_id, is_public, expires_at) 完全覆盖）
DROP INDEX IF EXISTS idx_files_is_deleted;
DROP INDEX IF EXISTS idx_spaces_parent;

-- 3. 新增活跃文件按时间倒序分页部分索引
CREATE INDEX IF NOT EXISTS idx_files_active_created
  ON files(created_at DESC, id DESC)
  WHERE is_deleted = 0;

-- 4. Outbox 认领与租约回收索引补齐尾列 created_at，消除 claimJobs 全部子分支 TEMP B-TREE
DROP INDEX IF EXISTS idx_outbox_consumer_jobs_claim;
CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_claim
  ON outbox_consumer_jobs(consumer_name, status, available_at, created_at);

DROP INDEX IF EXISTS idx_outbox_consumer_jobs_processing_lease;
CREATE INDEX IF NOT EXISTS idx_outbox_consumer_jobs_processing_lease
  ON outbox_consumer_jobs(consumer_name, leased_until, created_at)
  WHERE status = 'processing';

-- 5. 幂等清理潜在历史 NULL 并建立 BEFORE INSERT/UPDATE 触发器永久封禁 files/folders.is_deleted IS NULL
UPDATE files SET is_deleted = 0 WHERE is_deleted IS NULL;
UPDATE folders SET is_deleted = 0 WHERE is_deleted IS NULL;

CREATE TRIGGER IF NOT EXISTS trg_files_reject_null_is_deleted_insert
BEFORE INSERT ON files
FOR EACH ROW
WHEN NEW.is_deleted IS NULL
BEGIN
  SELECT RAISE(ABORT, 'files.is_deleted cannot be NULL');
END;

CREATE TRIGGER IF NOT EXISTS trg_files_reject_null_is_deleted_update
BEFORE UPDATE OF is_deleted ON files
FOR EACH ROW
WHEN NEW.is_deleted IS NULL
BEGIN
  SELECT RAISE(ABORT, 'files.is_deleted cannot be NULL');
END;

CREATE TRIGGER IF NOT EXISTS trg_folders_reject_null_is_deleted_insert
BEFORE INSERT ON folders
FOR EACH ROW
WHEN NEW.is_deleted IS NULL
BEGIN
  SELECT RAISE(ABORT, 'folders.is_deleted cannot be NULL');
END;

CREATE TRIGGER IF NOT EXISTS trg_folders_reject_null_is_deleted_update
BEFORE UPDATE OF is_deleted ON folders
FOR EACH ROW
WHEN NEW.is_deleted IS NULL
BEGIN
  SELECT RAISE(ABORT, 'folders.is_deleted cannot be NULL');
END;
