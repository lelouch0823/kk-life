-- Migration number: 0122   2026-12-13
-- 审查加固迁移（严格纯幂等 DDL，不含 ALTER TABLE ADD COLUMN）：
-- 1. 补齐 user_role_assignments 的 AFTER UPDATE 投影触发器，消除角色 UPDATE 后 salespersons.is_active 漂移；
-- 2. 优化 stores 改名同步触发器，跳过已由 users 单向投影更新的 salespersons 行，消除双重写入放大；
-- 3. 清理 0118 冗余前缀索引 idx_ura_user_id（已被 UNIQUE(user_id, role, scope_type, scope_id) 最左前缀覆盖）。

-- ===========================================================================
-- 1. 优化 stores 改名同步触发器（避免对已由 users 投影更新的行重复写入）
-- ===========================================================================

DROP TRIGGER IF EXISTS trg_stores_sync_name_to_users_and_salespersons;
CREATE TRIGGER IF NOT EXISTS trg_stores_sync_name_to_users_and_salespersons
AFTER UPDATE OF name ON stores
FOR EACH ROW
WHEN COALESCE(OLD.name, '') != COALESCE(NEW.name, '')
BEGIN
    UPDATE users
    SET store = NEW.name,
        updated_at = COALESCE(NEW.updated_at, unixepoch() * 1000)
    WHERE primary_store_id = NEW.id;

    UPDATE salespersons
    SET store = NEW.name,
        updated_at = COALESCE(NEW.updated_at, unixepoch() * 1000)
    WHERE store_id = NEW.id
      AND COALESCE(store, '') != COALESCE(NEW.name, '');
END;

-- ===========================================================================
-- 2. 补齐 user_role_assignments AFTER UPDATE 触发器（同步 salespersons.is_active）
-- ===========================================================================

DROP TRIGGER IF EXISTS trg_ura_sync_salesperson_active_au;
CREATE TRIGGER IF NOT EXISTS trg_ura_sync_salesperson_active_au
AFTER UPDATE OF user_id, role ON user_role_assignments
FOR EACH ROW
WHEN OLD.role = 'sales' OR NEW.role = 'sales'
BEGIN
    UPDATE salespersons
    SET is_active = CASE
            WHEN EXISTS (
                SELECT 1 FROM user_role_assignments ura
                WHERE ura.user_id = OLD.user_id AND ura.role = 'sales'
            )
                 AND COALESCE((SELECT u.is_active FROM users u WHERE u.id = OLD.user_id), 0) = 1
              THEN 1
            ELSE 0
        END,
        updated_at = unixepoch() * 1000
    WHERE user_id = OLD.user_id;

    UPDATE salespersons
    SET is_active = CASE
            WHEN EXISTS (
                SELECT 1 FROM user_role_assignments ura
                WHERE ura.user_id = NEW.user_id AND ura.role = 'sales'
            )
                 AND COALESCE((SELECT u.is_active FROM users u WHERE u.id = NEW.user_id), 0) = 1
              THEN 1
            ELSE 0
        END,
        updated_at = unixepoch() * 1000
    WHERE user_id = NEW.user_id
      AND NEW.user_id != OLD.user_id;
END;

-- ===========================================================================
-- 3. 清理 0118 冗余前缀索引（被 UNIQUE(user_id, role, scope_type, scope_id) 覆盖）
-- ===========================================================================

DROP INDEX IF EXISTS idx_ura_user_id;
