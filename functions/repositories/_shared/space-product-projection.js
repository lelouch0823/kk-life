/**
 * 空间商品与文件投影共享 SQL 片段（CAT-09 单一真源）
 * ====================================================
 *
 * 统一供 `SpaceRepository` 与 `functions/api/space/[token].js` 消费，彻底消除三处复制粘贴 SQL 漂移：
 * 1. 商品价格优先取绑定变体价，其次取 `product_projection.min_price`，再回退活跃变体最小价（绝不泄露归档变体清仓价）；
 * 2. 变体主图强制校验 `files.is_deleted = 0`，且将 `OR`-JOIN 拆分为 `EXISTS(id=?) OR EXISTS(storage_key=?)`
 *    确保分别走主键与 `idx_files_storage_key_active_order`，绝不触发活跃 `files` 全扫；
 * 3. `SPACE_ACTIVE_VARIANT_PRIMARY_IMAGE_JOIN_SQL` + `SPACE_VARIANT_IMAGE_PROJECTION_SQL` 联用，
 *    同 SELECT 内仅求值一次活跃变体主图，彻底消除双次重复标量子查询；
 * 4. 文件列采用显式安全白名单，杜绝 `SELECT f.*` 泄露 `content_hash`/`original_hash`/`created_by`。
 */

export const SPACE_SAFE_FILE_COLUMNS_F = `
  f.id,
  f.folder_id,
  f.name,
  f.original_name,
  f.size,
  f.mime_type,
  f.storage_key,
  f.is_public,
  f.status,
  f.created_at,
  f.updated_at
`;

export const SPACE_PRODUCT_PROJECTION_COLUMNS_SQL = `
  p.id as p_bound_id,
  p.spu as p_sku,
  CASE
    WHEN s.product_id IS NULL THEN NULL
    WHEN p.id IS NULL THEN 'archived'
    WHEN COALESCE(pp.active_variant_count, 0) > 0 THEN 'active'
    ELSE 'archived'
  END as p_status,
  p.brand as p_brand,
  p.series as p_series,
  (
    SELECT json_group_object(pd.id, pd.name)
    FROM product_dimensions pd
    WHERE pd.product_id = p.id
  ) as p_dimension_map,
  COALESCE(
    CASE WHEN pv.status = 'active' THEN pv.price ELSE NULL END,
    pp.min_price,
    (SELECT MIN(price) FROM product_variants WHERE product_id = p.id AND status = 'active'),
    0
  ) as p_price,
  p.specifications as p_specs,
  p.images as p_images,
  pv.id as pv_bound_id,
  pv.sku as pv_sku,
  pv.status as pv_status,
  pv.price as pv_price,
  pv.options_values as pv_options_values
`;

const ACTIVE_FILE_EXISTS_FOR_VI_SQL = `(
  EXISTS (SELECT 1 FROM files vif WHERE vif.id = vi.image_id AND vif.is_deleted = 0)
  OR EXISTS (SELECT 1 FROM files vif WHERE vif.storage_key = vi.image_id AND vif.is_deleted = 0)
)`;

export const SPACE_ACTIVE_VARIANT_PRIMARY_IMAGE_EXPR_SQL = `
  (
    SELECT vi.image_id
    FROM variant_images vi
    WHERE vi.variant_id = s.variant_id
      AND vi.is_primary = 1
      AND ${ACTIVE_FILE_EXISTS_FOR_VI_SQL}
    ORDER BY vi.sort_order ASC, vi.created_at ASC
    LIMIT 1
  )
`;

export const SPACE_ACTIVE_VARIANT_PRIMARY_IMAGE_JOIN_SQL = `
  LEFT JOIN variant_images vi_primary
    ON vi_primary.id = (
      SELECT vi.id
      FROM variant_images vi
      WHERE vi.variant_id = s.variant_id
        AND vi.is_primary = 1
        AND ${ACTIVE_FILE_EXISTS_FOR_VI_SQL}
      ORDER BY vi.sort_order ASC, vi.created_at ASC
      LIMIT 1
    )
`;

export const SPACE_ACTIVE_VARIANT_PRIMARY_IMAGE_SCALAR_SQL = `
  ${SPACE_ACTIVE_VARIANT_PRIMARY_IMAGE_EXPR_SQL} as display_image_id
`;

export const SPACE_VARIANT_IMAGE_PROJECTION_SQL = `
  vi_primary.image_id as variant_primary_image_id,
  COALESCE(
    vi_primary.image_id,
    CASE
      WHEN pv.image_id IS NOT NULL AND (
        EXISTS (SELECT 1 FROM files pvf WHERE pvf.id = pv.image_id AND pvf.is_deleted = 0)
        OR EXISTS (SELECT 1 FROM files pvf WHERE pvf.storage_key = pv.image_id AND pvf.is_deleted = 0)
      ) THEN pv.image_id
      ELSE NULL
    END,
    json_extract(p.images, '$[0]')
  ) as display_image_id
`;
