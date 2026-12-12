-- Migration number: 0119   2026-12-12
-- 统一身份单向投影触发器（与 0118 非幂等 DDL 严格分离）：
-- 1. 门店改名时自动同步 users.store 与 salespersons.store 展示名（绝不改写历史 orders.store_name_snapshot）
-- 2. users 资料或启用态更新时自动单向同步到 salespersons 外键投影锚点，彻底消除应用层双源漂移
-- 3. user_role_assignments 增删 sales 角色时自动联动 salespersons.is_active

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
    WHERE store_id = NEW.id;
END;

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
