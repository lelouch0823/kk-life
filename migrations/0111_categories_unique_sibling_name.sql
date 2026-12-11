-- 0111_categories_unique_sibling_name.sql
-- 同父级下分类名称唯一索引，保证层级分类树同级不重名
CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_parent_name ON categories(COALESCE(parent_id, ''), name);
