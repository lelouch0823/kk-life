-- =============================================================================
-- Migration 0129: Domain Invariants, Order-Line Reservation & Cost Allocation Ledgers
-- =============================================================================
-- 纯增量 DDL + 幂等 DML（严禁 DROP TABLE 重建父表、严禁混写 CREATE TRIGGER）：
-- 1. 新增订单行粒度预留台账 order_line_reservations 及活跃订单未发量幂等回填（P0-1）；
-- 2. 将历史 orders.status = 'delivered' 一次性归一化迁移为 'fulfilled'（P1-2）；
-- 3. 新增明细级采购成本分摊断点账本表 purchase_order_cost_allocations（P1-5）；
-- 4. 为 stocktake_items 新增可审计过账结果列 resolution_status（P2-1）。

-- -----------------------------------------------------------------------------
-- 1. 订单行粒度预留台账（B1 库存单一事件引擎真源）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_line_reservations (
  order_line_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  held_qty INTEGER NOT NULL DEFAULT 0 CHECK (held_qty >= 0),
  version INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (order_line_id) REFERENCES order_lines(id) ON DELETE CASCADE,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_order_line_reservations_order
  ON order_line_reservations(order_id);

CREATE INDEX IF NOT EXISTS idx_order_line_reservations_variant_held
  ON order_line_reservations(variant_id, held_qty)
  WHERE held_qty > 0;

-- 从现役未归档活跃订单（confirmed / production / shipping / arrived）未发数量幂等回填
INSERT OR IGNORE INTO order_line_reservations (
  order_line_id,
  order_id,
  variant_id,
  held_qty,
  version,
  updated_at
)
SELECT
  ol.id,
  ol.order_id,
  ol.variant_id,
  MAX(COALESCE(ol.ordered_qty, 0) - COALESCE(ol.cancelled_qty, 0) - COALESCE(ol.shipped_qty, 0), 0),
  0,
  COALESCE(ol.updated_at, o.updated_at, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
FROM order_lines ol
INNER JOIN orders o ON o.id = ol.order_id
INNER JOIN product_variants pv ON pv.id = ol.variant_id
WHERE o.archived_at IS NULL
  AND o.status IN ('confirmed', 'production', 'shipping', 'arrived')
  AND ol.variant_id IS NOT NULL
  AND MAX(COALESCE(ol.ordered_qty, 0) - COALESCE(ol.cancelled_qty, 0) - COALESCE(ol.shipped_qty, 0), 0) > 0;

-- -----------------------------------------------------------------------------
-- 2. 存量历史 'delivered' 订单状态一次性归一化为规范态 'fulfilled'
-- -----------------------------------------------------------------------------
UPDATE orders
SET status = 'fulfilled'
WHERE status = 'delivered';

-- -----------------------------------------------------------------------------
-- 3. 采购单明细级成本分摊账本表（支持分块断点续跑与精确差额 MAC）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS purchase_order_cost_allocations (
  id TEXT PRIMARY KEY,
  purchase_order_id TEXT NOT NULL,
  po_item_id TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  target_version INTEGER NOT NULL,
  prev_landed_cost REAL NOT NULL,
  next_landed_cost REAL NOT NULL,
  applied_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(po_item_id, target_version),
  FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders(id) ON DELETE CASCADE,
  FOREIGN KEY (po_item_id) REFERENCES purchase_order_items(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_po_cost_allocations_po_version_pending
  ON purchase_order_cost_allocations(purchase_order_id, target_version, applied_at);

CREATE INDEX IF NOT EXISTS idx_po_cost_allocations_item_applied
  ON purchase_order_cost_allocations(po_item_id, applied_at DESC, target_version DESC);

-- -----------------------------------------------------------------------------
-- 4. 盘点明细可审计终态列（支持识别硬删缺失变体 skipped_missing_variant）
-- -----------------------------------------------------------------------------
ALTER TABLE stocktake_items ADD COLUMN resolution_status TEXT NOT NULL DEFAULT 'pending';

UPDATE stocktake_items
SET resolution_status = 'adjusted'
WHERE adjusted_at IS NOT NULL
  AND resolution_status = 'pending';
