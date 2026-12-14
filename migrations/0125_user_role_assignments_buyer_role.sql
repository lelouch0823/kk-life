-- Migration number: 0125   2026-12-14
-- 扩充 Scoped RBAC 角色授权表 user_role_assignments.role CHECK 约束以支持品牌买手 / 采购（buyer）角色：
-- - user_role_assignments 为无下游外键引用的叶子表，可安全重建；
-- - 关联触发器将在独立迁移 0126 中幂等重建（遵循 CREATE TRIGGER 与 ALTER TABLE 严格分离规范）。

CREATE TABLE IF NOT EXISTS user_role_assignments_safe (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN (
        'admin',
        'manager',
        'buyer',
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

INSERT INTO user_role_assignments_safe (
    id, user_id, role, scope_type, scope_id, granted_by, created_at
)
SELECT id, user_id, role, scope_type, scope_id, granted_by, created_at
FROM user_role_assignments;

-- 先移除引用 user_role_assignments 的跨表触发器，避免 SQLite 在 ALTER TABLE RENAME 时校验失败；
-- 0126 迁移将幂等重建全部 4 条统一身份投影触发器。
DROP TRIGGER IF EXISTS trg_users_sync_salesperson_projection;
DROP TABLE user_role_assignments;
ALTER TABLE user_role_assignments_safe RENAME TO user_role_assignments;

CREATE INDEX IF NOT EXISTS idx_ura_scope_role
    ON user_role_assignments(scope_type, scope_id, role, user_id);
