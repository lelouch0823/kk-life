-- Migration number: 0117   2026-12-12
-- 重建 files_fts 外部内容表全文索引（修复 0034 历史初始填充写入 0 行问题）

INSERT INTO files_fts(files_fts) VALUES('rebuild');
