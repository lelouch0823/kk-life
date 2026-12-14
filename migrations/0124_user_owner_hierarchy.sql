-- 0124: 唯一系统主理人（Owner）层级字段与防夺权约束
-- 目标：在 users 表新增 is_owner 标志，通过唯一部分索引保证全库最多仅 1 位主理人，
--       并将存量库中最早的活跃全局超级管理员（优先 system:bootstrap）幂等初始化为主理人。

ALTER TABLE users ADD COLUMN is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1));

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_single_owner
  ON users(is_owner)
  WHERE is_owner = 1;

-- 幂等回填：仅当全库尚无主理人时，选取最早的活跃全局 admin（优先 system:bootstrap）设为主理人
UPDATE users
SET is_owner = 1
WHERE id = (
  SELECT u.id
  FROM users u
  JOIN user_role_assignments ura
    ON ura.user_id = u.id
   AND ura.role = 'admin'
   AND ura.scope_type = 'global'
  WHERE COALESCE(u.is_active, 1) = 1
    AND NOT EXISTS (SELECT 1 FROM users WHERE is_owner = 1)
  ORDER BY
    CASE WHEN ura.granted_by = 'system:bootstrap' THEN 0 ELSE 1 END ASC,
    u.created_at ASC,
    u.id ASC
  LIMIT 1
);
