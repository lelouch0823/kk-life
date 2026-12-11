-- Migration number: 0116   2026-12-12
-- 触发器治理：
-- 1. 重建 0038 被 0065 销毁的 orders 变体归属完整性触发器
-- 2. 修复 0039 全部 5 个 variant_images 主图触发器使用毫秒级 unixepoch() * 1000
-- 3. 优化 0072 order_summary_projection 触发器：AFTER UPDATE 限定精确 OF 列清单，统一使用 ON CONFLICT(order_id) DO UPDATE
-- 4. 新增 payments 金额正负号与 visual_search_quota.scope 非破坏性校验触发器

-- ===========================================================================
-- 1. 重建 orders 变体绑定完整性触发器（对照 0038_variant_binding_integrity.sql）
-- ===========================================================================

DROP TRIGGER IF EXISTS trg_orders_variant_binding_insert;
CREATE TRIGGER IF NOT EXISTS trg_orders_variant_binding_insert
BEFORE INSERT ON orders
FOR EACH ROW
WHEN NEW.variant_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'orders.variant_id requires matching product_id')
  WHERE NEW.product_id IS NULL;

  SELECT RAISE(ABORT, 'orders.variant_id must belong to product_id')
  WHERE NOT EXISTS (
    SELECT 1
    FROM product_variants pv
    WHERE pv.id = NEW.variant_id
      AND pv.product_id = NEW.product_id
  );
END;

DROP TRIGGER IF EXISTS trg_orders_variant_binding_update;
CREATE TRIGGER IF NOT EXISTS trg_orders_variant_binding_update
BEFORE UPDATE OF product_id, variant_id ON orders
FOR EACH ROW
WHEN NEW.variant_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'orders.variant_id requires matching product_id')
  WHERE NEW.product_id IS NULL;

  SELECT RAISE(ABORT, 'orders.variant_id must belong to product_id')
  WHERE NOT EXISTS (
    SELECT 1
    FROM product_variants pv
    WHERE pv.id = NEW.variant_id
      AND pv.product_id = NEW.product_id
  );
END;

-- ===========================================================================
-- 2. 重建 variant_images 全部 5 个主图触发器（统一毫秒级 unixepoch() * 1000）
-- ===========================================================================

DROP TRIGGER IF EXISTS trg_variant_images_primary_insert_guard;
CREATE TRIGGER IF NOT EXISTS trg_variant_images_primary_insert_guard
BEFORE INSERT ON variant_images
FOR EACH ROW
WHEN NEW.is_primary = 1
BEGIN
  UPDATE variant_images
  SET is_primary = 0, updated_at = unixepoch() * 1000
  WHERE variant_id = NEW.variant_id
    AND is_primary = 1;
END;

DROP TRIGGER IF EXISTS trg_variant_images_primary_update_guard;
CREATE TRIGGER IF NOT EXISTS trg_variant_images_primary_update_guard
BEFORE UPDATE OF is_primary, variant_id ON variant_images
FOR EACH ROW
WHEN NEW.is_primary = 1
BEGIN
  UPDATE variant_images
  SET is_primary = 0, updated_at = unixepoch() * 1000
  WHERE variant_id = NEW.variant_id
    AND id <> NEW.id
    AND is_primary = 1;
END;

DROP TRIGGER IF EXISTS trg_variant_images_primary_repair_after_insert;
CREATE TRIGGER IF NOT EXISTS trg_variant_images_primary_repair_after_insert
AFTER INSERT ON variant_images
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM variant_images vi
  WHERE vi.variant_id = NEW.variant_id
    AND vi.is_primary = 1
)
BEGIN
  UPDATE variant_images
  SET is_primary = 1, updated_at = unixepoch() * 1000
  WHERE id = NEW.id;
END;

DROP TRIGGER IF EXISTS trg_variant_images_primary_repair_after_delete;
CREATE TRIGGER IF NOT EXISTS trg_variant_images_primary_repair_after_delete
AFTER DELETE ON variant_images
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM variant_images vi
  WHERE vi.variant_id = OLD.variant_id
    AND vi.is_primary = 1
)
BEGIN
  UPDATE variant_images
  SET is_primary = 1, updated_at = unixepoch() * 1000
  WHERE id = (
    SELECT vi.id
    FROM variant_images vi
    WHERE vi.variant_id = OLD.variant_id
    ORDER BY vi.sort_order ASC, vi.created_at ASC, vi.id ASC
    LIMIT 1
  );
END;

-- 注意：仅在跨变体迁移（OLD.variant_id <> NEW.variant_id）时触发主图修复；
-- 若在同变体内部降级 is_primary = 0 时立即反修为 1，会与 BEFORE INSERT / BEFORE UPDATE
-- 降级守卫及 VariantImageRepository.setPrimary/addImage 冲突并触发 idx_variant_images_single_primary 崩溃。
DROP TRIGGER IF EXISTS trg_variant_images_primary_repair_after_update;
CREATE TRIGGER IF NOT EXISTS trg_variant_images_primary_repair_after_update
AFTER UPDATE OF variant_id, is_primary ON variant_images
FOR EACH ROW
WHEN OLD.variant_id <> NEW.variant_id
BEGIN
  UPDATE variant_images
  SET is_primary = 1, updated_at = unixepoch() * 1000
  WHERE id = (
    SELECT vi.id
    FROM variant_images vi
    WHERE vi.variant_id = OLD.variant_id
    ORDER BY vi.sort_order ASC, vi.created_at ASC, vi.id ASC
    LIMIT 1
  )
  AND NOT EXISTS (
    SELECT 1
    FROM variant_images vi
    WHERE vi.variant_id = OLD.variant_id
      AND vi.is_primary = 1
  );

  UPDATE variant_images
  SET is_primary = 1, updated_at = unixepoch() * 1000
  WHERE id = (
    SELECT vi.id
    FROM variant_images vi
    WHERE vi.variant_id = NEW.variant_id
    ORDER BY vi.sort_order ASC, vi.created_at ASC, vi.id ASC
    LIMIT 1
  )
  AND NOT EXISTS (
    SELECT 1
    FROM variant_images vi
    WHERE vi.variant_id = NEW.variant_id
      AND vi.is_primary = 1
  );
END;

-- ===========================================================================
-- 3. 优化 order_summary_projection 触发器（OF 精确列清单 + ON CONFLICT DO UPDATE）
-- ===========================================================================

DROP TRIGGER IF EXISTS trg_order_summary_projection_orders_ai;
CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_orders_ai
AFTER INSERT ON orders
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id = NEW.id
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id = NEW.id
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id = NEW.id AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id = NEW.id
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

DROP TRIGGER IF EXISTS trg_order_summary_projection_orders_au;
CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_orders_au
AFTER UPDATE OF delivery_status, delivered_at ON orders
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id = NEW.id
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id = NEW.id
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id = NEW.id AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id = NEW.id
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

DROP TRIGGER IF EXISTS trg_order_summary_projection_order_lines_ai;
CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_lines_ai
AFTER INSERT ON order_lines
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id = NEW.order_id
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id = NEW.order_id
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id = NEW.order_id AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id = NEW.order_id
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

DROP TRIGGER IF EXISTS trg_order_summary_projection_order_lines_au;
CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_lines_au
AFTER UPDATE OF order_id, snapshot_name, ordered_qty, procured_qty, received_qty, shipped_qty, cancelled_qty, created_at, id ON order_lines
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id IN (OLD.order_id, NEW.order_id)
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id IN (OLD.order_id, NEW.order_id)
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id IN (OLD.order_id, NEW.order_id) AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id IN (OLD.order_id, NEW.order_id)
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

DROP TRIGGER IF EXISTS trg_order_summary_projection_order_lines_ad;
CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_lines_ad
AFTER DELETE ON order_lines
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id = OLD.order_id
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id = OLD.order_id
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id = OLD.order_id AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id = OLD.order_id
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

DROP TRIGGER IF EXISTS trg_order_summary_projection_order_returns_ai;
CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_returns_ai
AFTER INSERT ON order_returns
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id = NEW.order_id
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id = NEW.order_id
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id = NEW.order_id AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id = NEW.order_id
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

DROP TRIGGER IF EXISTS trg_order_summary_projection_order_returns_au;
CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_returns_au
AFTER UPDATE OF order_id, quantity, status ON order_returns
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id IN (OLD.order_id, NEW.order_id)
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id IN (OLD.order_id, NEW.order_id)
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id IN (OLD.order_id, NEW.order_id) AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id IN (OLD.order_id, NEW.order_id)
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

DROP TRIGGER IF EXISTS trg_order_summary_projection_order_returns_ad;
CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_returns_ad
AFTER DELETE ON order_returns
BEGIN
  INSERT INTO order_summary_projection (
    order_id, snapshot_name, display_status, ordered_qty, procured_qty, received_qty,
    shipped_qty, returned_qty, cancelled_qty, effective_delivery_status, updated_at
  )
  SELECT
    o.id,
    line_snapshot.snapshot_name,
    CASE
      WHEN line_agg.order_id IS NULL THEN NULL
      WHEN line_agg.ordered_qty > 0 AND line_agg.cancelled_qty >= line_agg.ordered_qty THEN 'cancelled'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.shipped_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'completed'
      WHEN line_agg.shipped_qty > 0 THEN 'partially_shipped'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.received_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'ready'
      WHEN line_agg.received_qty > 0 THEN 'partially_received'
      WHEN MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) > 0 AND line_agg.procured_qty >= MAX(line_agg.ordered_qty - line_agg.cancelled_qty, 0) THEN 'fully_procured'
      WHEN line_agg.procured_qty > 0 THEN 'partially_procured'
      ELSE 'unprocured'
    END,
    COALESCE(line_agg.ordered_qty, 0),
    COALESCE(line_agg.procured_qty, 0),
    COALESCE(line_agg.received_qty, 0),
    COALESCE(line_agg.shipped_qty, 0),
    COALESCE(return_agg.returned_qty, 0),
    COALESCE(line_agg.cancelled_qty, 0),
    CASE
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0
        AND COALESCE(return_agg.returned_qty, 0) >= COALESCE(line_agg.shipped_qty, 0)
        AND COALESCE(return_agg.returned_qty, 0) > 0 THEN 'returned'
      WHEN COALESCE(return_agg.returned_qty, 0) > 0 THEN 'partially_returned'
      WHEN LOWER(TRIM(COALESCE(o.delivery_status, ''))) IN ('not_shipped', 'in_transit', 'delivered', 'partially_returned', 'returned')
        THEN LOWER(TRIM(o.delivery_status))
      WHEN COALESCE(o.delivered_at, 0) > 0 THEN 'delivered'
      WHEN COALESCE(line_agg.shipped_qty, 0) > 0 THEN 'in_transit'
      ELSE 'not_shipped'
    END,
    COALESCE(o.updated_at, o.created_at)
  FROM orders o
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
      COALESCE(SUM(procured_qty), 0) AS procured_qty,
      COALESCE(SUM(received_qty), 0) AS received_qty,
      COALESCE(SUM(shipped_qty), 0) AS shipped_qty,
      COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
    FROM order_lines
    WHERE order_id = OLD.order_id
    GROUP BY order_id
  ) line_agg ON line_agg.order_id = o.id
  LEFT JOIN (
    SELECT
      order_id,
      COALESCE(SUM(quantity), 0) AS returned_qty
    FROM order_returns
    WHERE status != 'cancelled' AND order_id = OLD.order_id
    GROUP BY order_id
  ) return_agg ON return_agg.order_id = o.id
  LEFT JOIN (
    SELECT ranked_lines.order_id, ranked_lines.snapshot_name
    FROM (
      SELECT
        order_id,
        snapshot_name,
        ROW_NUMBER() OVER (
          PARTITION BY order_id
          ORDER BY created_at ASC, id ASC
        ) AS row_num
      FROM order_lines
      WHERE order_id = OLD.order_id AND COALESCE(snapshot_name, '') != ''
    ) ranked_lines
    WHERE ranked_lines.row_num = 1
  ) line_snapshot ON line_snapshot.order_id = o.id
  WHERE o.id = OLD.order_id
  ON CONFLICT(order_id) DO UPDATE SET
    snapshot_name = excluded.snapshot_name,
    display_status = excluded.display_status,
    ordered_qty = excluded.ordered_qty,
    procured_qty = excluded.procured_qty,
    received_qty = excluded.received_qty,
    shipped_qty = excluded.shipped_qty,
    returned_qty = excluded.returned_qty,
    cancelled_qty = excluded.cancelled_qty,
    effective_delivery_status = excluded.effective_delivery_status,
    updated_at = excluded.updated_at;
END;

-- ===========================================================================
-- 4. 非破坏性数据完整性校验触发器（payments 正负号 & visual_search_quota.scope）
-- ===========================================================================

DROP TRIGGER IF EXISTS trg_payments_type_amount_sign_insert;
CREATE TRIGGER IF NOT EXISTS trg_payments_type_amount_sign_insert
BEFORE INSERT ON payments
FOR EACH ROW
WHEN NEW.type IS NULL
  OR NEW.amount IS NULL
  OR NOT ((NEW.type = 'payment' AND NEW.amount > 0) OR (NEW.type = 'refund' AND NEW.amount < 0))
BEGIN
  SELECT RAISE(ABORT, 'payments.amount sign must match payments.type (payment > 0, refund < 0)');
END;

DROP TRIGGER IF EXISTS trg_payments_type_amount_sign_update;
CREATE TRIGGER IF NOT EXISTS trg_payments_type_amount_sign_update
BEFORE UPDATE OF type, amount ON payments
FOR EACH ROW
WHEN NEW.type IS NULL
  OR NEW.amount IS NULL
  OR NOT ((NEW.type = 'payment' AND NEW.amount > 0) OR (NEW.type = 'refund' AND NEW.amount < 0))
BEGIN
  SELECT RAISE(ABORT, 'payments.amount sign must match payments.type (payment > 0, refund < 0)');
END;

DROP TRIGGER IF EXISTS trg_visual_search_quota_scope_insert;
CREATE TRIGGER IF NOT EXISTS trg_visual_search_quota_scope_insert
BEFORE INSERT ON visual_search_quota
FOR EACH ROW
WHEN NEW.scope IS NULL OR NEW.scope NOT IN ('online', 'backfill', 'total')
BEGIN
  SELECT RAISE(ABORT, 'visual_search_quota.scope must be one of online, backfill, total');
END;

DROP TRIGGER IF EXISTS trg_visual_search_quota_scope_update;
CREATE TRIGGER IF NOT EXISTS trg_visual_search_quota_scope_update
BEFORE UPDATE OF scope ON visual_search_quota
FOR EACH ROW
WHEN NEW.scope IS NULL OR NEW.scope NOT IN ('online', 'backfill', 'total')
BEGIN
  SELECT RAISE(ABORT, 'visual_search_quota.scope must be one of online, backfill, total');
END;
