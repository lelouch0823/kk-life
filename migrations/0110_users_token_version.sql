-- 0110_users_token_version.sql
-- 管理端用户令牌版本号，用于登出、改密、改角色与权限变更时即时作废已签发 JWT（H-03）
ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1;
