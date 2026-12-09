-- Migration: 0107_cleanup_redundant_indexes.sql
-- Description: Drop 4 redundant explicit indexes that fully overlap PK or UNIQUE constraints/indexes

-- 1. Overlaps products(spu) UNIQUE autoindex (0043_products_remove_business_fields.sql)
DROP INDEX IF EXISTS idx_products_spu;

-- 2. Overlaps space_salesperson_shares PRIMARY KEY(space_id, salesperson_id) (0028_add_space_sharing.sql)
DROP INDEX IF EXISTS idx_space_shares_space_salesperson;

-- 3. Overlaps variant_images UNIQUE(variant_id, sort_order) (0039_variant_images.sql)
DROP INDEX IF EXISTS idx_variant_images_variant_sort;

-- 4. Superseded by partial unique index idx_oauth_tokens_refresh_unique (0096_oauth_refresh_token_unique.sql)
DROP INDEX IF EXISTS idx_oauth_tokens_refresh;
