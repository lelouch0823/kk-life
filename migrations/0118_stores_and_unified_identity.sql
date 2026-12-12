-- Migration number: 0118   2026-12-12
-- 多门店实体、统一用户身份（users）、Scoped RBAC（user_role_assignments）、
-- 全站统一有状态会话（user_sessions）以及订单门店快照（orders.store_id / store_name_snapshot）。
--
-- 红线守卫：
-- 1. 严禁 DROP TABLE salespersons / orders（被外键 ON DELETE RESTRICT/CASCADE 引用）；
-- 2. 触发器独立置于 0119_unified_identity_projection_triggers.sql，本文件不含 CREATE TRIGGER。

-- ===========================================================================
-- 1. 一等公民门店表 (stores)
-- ===========================================================================

CREATE TABLE IF NOT EXISTS stores (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL UNIQUE,
    region TEXT,
    address TEXT,
    phone TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    has_local_inventory INTEGER NOT NULL DEFAULT 0,
    allow_cross_store_inventory_view INTEGER,
    share_inventory_to_peers INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK (is_active IN (0, 1)),
    CHECK (has_local_inventory IN (0, 1)),
    CHECK (allow_cross_store_inventory_view IS NULL OR allow_cross_store_inventory_view IN (0, 1)),
    CHECK (share_inventory_to_peers IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_stores_active_sort
    ON stores(is_active, sort_order ASC, name ASC);

-- 按存量 salespersons.store 去重自动初始化门店记录（幂等）
INSERT OR IGNORE INTO stores (
    id, code, name, is_active, has_local_inventory, share_inventory_to_peers,
    sort_order, created_at, updated_at
)
SELECT
    'store_' || LOWER(HEX(RANDOMBLOB(8))),
    'ST-' || UPPER(HEX(RANDOMBLOB(4))),
    TRIM(s.store),
    1,
    0,
    1,
    0,
    MIN(s.created_at),
    MAX(s.updated_at)
FROM salespersons s
WHERE s.store IS NOT NULL AND TRIM(s.store) != ''
GROUP BY TRIM(s.store);

-- ===========================================================================
-- 2. 增量扩展 users 为全站唯一身份真源
-- ===========================================================================

ALTER TABLE users ADD COLUMN phone TEXT;
ALTER TABLE users ADD COLUMN primary_store_id TEXT REFERENCES stores(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN store TEXT;
ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN wechat_openid TEXT;
ALTER TABLE users ADD COLUMN last_login_at INTEGER;
ALTER TABLE users ADD COLUMN last_login_ip TEXT;
ALTER TABLE users ADD COLUMN last_login_device TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_unique
    ON users(phone) WHERE phone IS NOT NULL AND TRIM(phone) != '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wechat_openid_unique
    ON users(wechat_openid) WHERE wechat_openid IS NOT NULL AND TRIM(wechat_openid) != '';

CREATE INDEX IF NOT EXISTS idx_users_active_created
    ON users(is_active, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_users_primary_store
    ON users(primary_store_id) WHERE primary_store_id IS NOT NULL;

-- ===========================================================================
-- 3. Scoped RBAC 多角色作用域授权表 (user_role_assignments)
-- ===========================================================================

CREATE TABLE IF NOT EXISTS user_role_assignments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN (
        'admin',
        'manager',
        'store_manager',
        'sales',
        'viewer',
        'auditor',
        'user'
    )),
    scope_type TEXT NOT NULL DEFAULT 'global' CHECK(scope_type IN ('global', 'store')),
    scope_id TEXT NOT NULL DEFAULT '*',
    granted_by TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(user_id, role, scope_type, scope_id),
    CHECK (
        (scope_type = 'global' AND scope_id = '*') OR
        (scope_type = 'store' AND TRIM(scope_id) != '' AND scope_id != '*')
    ),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ura_user_id
    ON user_role_assignments(user_id);

CREATE INDEX IF NOT EXISTS idx_ura_scope_role
    ON user_role_assignments(scope_type, scope_id, role, user_id);

-- ===========================================================================
-- 4. 全站统一有状态双令牌会话表 (user_sessions)
-- ===========================================================================

CREATE TABLE IF NOT EXISTS user_sessions (
    id TEXT PRIMARY KEY,
    family_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    refresh_token_hash TEXT NOT NULL UNIQUE,
    token_version INTEGER NOT NULL DEFAULT 1,
    client_surface TEXT NOT NULL DEFAULT 'web',
    device_label TEXT,
    user_agent TEXT,
    ip_address TEXT,
    expires_at INTEGER NOT NULL,
    rotated_at INTEGER,
    revoked_at INTEGER,
    revoke_reason TEXT,
    last_used_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user
    ON user_sessions(user_id, revoked_at, expires_at);

CREATE INDEX IF NOT EXISTS idx_user_sessions_family
    ON user_sessions(family_id, revoked_at);

CREATE INDEX IF NOT EXISTS idx_user_sessions_expires
    ON user_sessions(expires_at);

CREATE INDEX IF NOT EXISTS idx_user_sessions_revoked_at
    ON user_sessions(revoked_at) WHERE revoked_at IS NOT NULL;

-- ===========================================================================
-- 5. salespersons 外键锚点列与 orders 下单门店快照列
-- ===========================================================================

ALTER TABLE salespersons ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE RESTRICT;
ALTER TABLE salespersons ADD COLUMN store_id TEXT REFERENCES stores(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_salespersons_user_id_unique
    ON salespersons(user_id) WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_salespersons_store_id
    ON salespersons(store_id) WHERE store_id IS NOT NULL;

ALTER TABLE orders ADD COLUMN store_id TEXT REFERENCES stores(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN store_name_snapshot TEXT;

CREATE INDEX IF NOT EXISTS idx_orders_store_created
    ON orders(store_id, created_at DESC) WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_orders_store_status_created
    ON orders(store_id, status, created_at DESC) WHERE archived_at IS NULL;

-- ===========================================================================
-- 6. 幂等回填历史数据（users / salespersons / user_role_assignments / user_sessions / orders）
-- ===========================================================================

-- 6.1 为存量 users 补齐全局角色授权记录
INSERT OR IGNORE INTO user_role_assignments (
    id, user_id, role, scope_type, scope_id, granted_by, created_at
)
SELECT
    'ura_' || u.id || '_' ||
    CASE
        WHEN u.role IN ('admin', 'manager', 'store_manager', 'sales', 'viewer', 'auditor', 'user') THEN u.role
        ELSE 'user'
    END || '_global',
    u.id,
    CASE
        WHEN u.role IN ('admin', 'manager', 'store_manager', 'sales', 'viewer', 'auditor', 'user') THEN u.role
        ELSE 'user'
    END,
    'global',
    '*',
    'migration:0118',
    u.created_at
FROM users u;

-- 6.2 将存量 salespersons 幂等回填至 users（1:1 共享主键 id，冲突安全避让 username/phone/wechat_openid）
INSERT OR IGNORE INTO users (
    id, username, password_hash, name, email, role, permissions,
    created_at, updated_at, token_version,
    phone, primary_store_id, store, is_active, must_change_password,
    wechat_openid, last_login_at, last_login_ip, last_login_device
)
SELECT
    s.id,
    CASE
        WHEN s.phone IS NOT NULL AND TRIM(s.phone) != ''
             AND NOT EXISTS (SELECT 1 FROM users u WHERE u.username = TRIM(s.phone))
             AND (SELECT COUNT(*) FROM salespersons s2 WHERE TRIM(COALESCE(s2.phone, '')) = TRIM(s.phone)) = 1
             AND NOT EXISTS (SELECT 1 FROM salespersons s3 WHERE s3.id != s.id AND TRIM(COALESCE(s3.name, '')) = TRIM(s.phone))
          THEN TRIM(s.phone)
        WHEN NOT EXISTS (SELECT 1 FROM users u WHERE u.username = TRIM(s.name))
             AND (SELECT COUNT(*) FROM salespersons s2 WHERE TRIM(s2.name) = TRIM(s.name)) = 1
             AND NOT EXISTS (SELECT 1 FROM salespersons s3 WHERE s3.id != s.id AND TRIM(COALESCE(s3.phone, '')) = TRIM(s.name))
          THEN TRIM(s.name)
        ELSE LOWER(REPLACE(TRIM(s.name), ' ', '_')) || '_' || REPLACE(s.id, '-', '')
    END,
    s.password_hash,
    TRIM(s.name),
    NULL,
    'sales',
    '[]',
    s.created_at,
    s.updated_at,
    COALESCE(s.token_version, 1),
    CASE
        WHEN s.phone IS NOT NULL AND TRIM(s.phone) != ''
             AND NOT EXISTS (SELECT 1 FROM users u WHERE u.phone = TRIM(s.phone))
             AND (SELECT COUNT(*) FROM salespersons s2 WHERE TRIM(COALESCE(s2.phone, '')) = TRIM(s.phone)) = 1
          THEN TRIM(s.phone)
        ELSE NULL
    END,
    (SELECT st.id FROM stores st WHERE st.name = TRIM(s.store) LIMIT 1),
    NULLIF(TRIM(COALESCE(s.store, '')), ''),
    COALESCE(s.is_active, 1),
    0,
    CASE
        WHEN s.wechat_openid IS NOT NULL AND TRIM(s.wechat_openid) != ''
             AND NOT EXISTS (SELECT 1 FROM users u WHERE u.wechat_openid = TRIM(s.wechat_openid))
             AND (SELECT COUNT(*) FROM salespersons s2 WHERE TRIM(COALESCE(s2.wechat_openid, '')) = TRIM(s.wechat_openid)) = 1
          THEN TRIM(s.wechat_openid)
        ELSE NULL
    END,
    s.last_login_at,
    s.last_login_ip,
    s.last_login_device
FROM salespersons s
WHERE s.user_id IS NULL;

-- 6.3 回填 salespersons.user_id 与 store_id，并彻底清空历史遗留明文密码列
UPDATE salespersons
SET user_id = id,
    store_id = COALESCE(store_id, (SELECT st.id FROM stores st WHERE st.name = TRIM(salespersons.store) LIMIT 1)),
    plain_password = NULL
WHERE user_id IS NULL
  AND EXISTS (SELECT 1 FROM users u WHERE u.id = salespersons.id);

-- 6.4 为回填的销售账号写入 Scoped RBAC 授权（有门店绑定 store 作用域，无门店降级 global 占位）
INSERT OR IGNORE INTO user_role_assignments (
    id, user_id, role, scope_type, scope_id, granted_by, created_at
)
SELECT
    'ura_' || s.user_id || '_sales_' || COALESCE(s.store_id, 'global'),
    s.user_id,
    'sales',
    CASE WHEN s.store_id IS NOT NULL THEN 'store' ELSE 'global' END,
    COALESCE(s.store_id, '*'),
    'migration:0118',
    s.created_at
FROM salespersons s
WHERE s.user_id IS NOT NULL;

-- 6.5 将未吊销的存量 sales_sessions 平滑迁入统一 user_sessions
INSERT OR IGNORE INTO user_sessions (
    id, family_id, user_id, refresh_token_hash, token_version,
    client_surface, device_label, user_agent, ip_address,
    expires_at, rotated_at, revoked_at, revoke_reason, last_used_at, created_at
)
SELECT
    ss.id, ss.family_id, ss.salesperson_id, ss.refresh_token_hash, ss.token_version,
    'web', ss.device_label, ss.user_agent, ss.ip_address,
    ss.expires_at, ss.rotated_at, ss.revoked_at, ss.revoke_reason, ss.last_used_at, ss.created_at
FROM sales_sessions ss
WHERE ss.revoked_at IS NULL
  AND EXISTS (SELECT 1 FROM users u WHERE u.id = ss.salesperson_id);

-- 6.6 为存量订单回填归属门店快照（仅回填未设置的记录）
UPDATE orders
SET store_id = (SELECT sp.store_id FROM salespersons sp WHERE sp.id = orders.salesperson_id),
    store_name_snapshot = (SELECT NULLIF(TRIM(COALESCE(sp.store, '')), '') FROM salespersons sp WHERE sp.id = orders.salesperson_id)
WHERE store_id IS NULL
  AND store_name_snapshot IS NULL;
