-- Migration number: 0114   2026-12-12
-- 补充 oauth_tokens.revoked_at 与 blobs.gc_eligible_at 列
-- 说明：仅包含非幂等 ALTER TABLE ADD COLUMN，与幂等 DDL / 触发器严格分离

ALTER TABLE oauth_tokens ADD COLUMN revoked_at INTEGER;

ALTER TABLE blobs ADD COLUMN gc_eligible_at INTEGER;
