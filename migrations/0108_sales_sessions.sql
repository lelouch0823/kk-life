-- 销售端有状态双令牌会话治理
-- 1. 为 salespersons 增加 token_version，用于改密/禁用/全设备踢下线时毫秒级失效已签发 Access JWT
-- 2. 新增 sales_sessions 表存储 Refresh Token SHA-256 哈希与会话家族，支持轮换与重放盗用熔断

ALTER TABLE salespersons ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS sales_sessions (
    id TEXT PRIMARY KEY,
    family_id TEXT NOT NULL,
    salesperson_id TEXT NOT NULL,
    refresh_token_hash TEXT NOT NULL UNIQUE,
    token_version INTEGER NOT NULL DEFAULT 1,
    device_label TEXT,
    user_agent TEXT,
    ip_address TEXT,
    expires_at INTEGER NOT NULL,
    rotated_at INTEGER,
    revoked_at INTEGER,
    revoke_reason TEXT,
    last_used_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (salesperson_id) REFERENCES salespersons(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sales_sessions_salesperson
    ON sales_sessions(salesperson_id, revoked_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_sales_sessions_family
    ON sales_sessions(family_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_sales_sessions_expires
    ON sales_sessions(expires_at);
