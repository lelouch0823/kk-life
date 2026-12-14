-- Migration number: 0126   2026-12-14
-- 重建 0125 叶子表重构后关联在 users / user_role_assignments 上的 4 条销售投影同步触发器（纯幂等 DDL，不含 ALTER TABLE）。

DROP TRIGGER IF EXISTS trg_users_sync_salesperson_projection;
CREATE TRIGGER IF NOT EXISTS trg_users_sync_salesperson_projection
AFTER UPDATE OF username, name, primary_store_id, store, phone, is_active ON users
FOR EACH ROW
BEGIN
    UPDATE salespersons
    SET name = COALESCE(NULLIF(TRIM(NEW.name), ''), NEW.username),
        store_id = NEW.primary_store_id,
        store = NEW.store,
        phone = NEW.phone,
        is_active = CASE
            WHEN NEW.is_active = 1
                 AND EXISTS (
                     SELECT 1 FROM user_role_assignments ura
                     WHERE ura.user_id = NEW.id AND ura.role = 'sales'
                 )
              THEN 1
            ELSE 0
        END,
        updated_at = COALESCE(NEW.updated_at, unixepoch() * 1000)
    WHERE user_id = NEW.id;
END;

DROP TRIGGER IF EXISTS trg_ura_sync_salesperson_active_ai;
CREATE TRIGGER IF NOT EXISTS trg_ura_sync_salesperson_active_ai
AFTER INSERT ON user_role_assignments
FOR EACH ROW
WHEN NEW.role = 'sales'
BEGIN
    UPDATE salespersons
    SET is_active = COALESCE(
            (SELECT CASE WHEN u.is_active = 1 THEN 1 ELSE 0 END FROM users u WHERE u.id = NEW.user_id),
            0
        ),
        updated_at = unixepoch() * 1000
    WHERE user_id = NEW.user_id;
END;

DROP TRIGGER IF EXISTS trg_ura_sync_salesperson_active_ad;
CREATE TRIGGER IF NOT EXISTS trg_ura_sync_salesperson_active_ad
AFTER DELETE ON user_role_assignments
FOR EACH ROW
WHEN OLD.role = 'sales'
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
END;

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
