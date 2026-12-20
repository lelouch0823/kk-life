import { parseRepoPagination } from '../api/utils/pagination.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import {
  normalizePurchaseOrderProgress,
  summarizePurchaseOrderItems,
  toNumber,
} from './purchase-order-read-model.js';
import { mapPurchaseOrderSnapshotFields } from './purchase-order-snapshot.js';

export async function findPurchaseOrderDetail({ db, id }) {
  const po = await db.prepare(`SELECT * FROM purchase_orders WHERE id = ?`).bind(id).first();
  if (!po) return null;

  // items 和 receipts 查询无依赖关系，并行执行减少延迟
  const [itemsResult, receiptsResult] = await Promise.all([
    db
      .prepare(
        `
    SELECT
      poi.*,
      p.name AS product_name,
      p.spu AS product_sku,
      p.brand AS product_brand,
      p.images AS product_images,
      p.specifications AS product_specifications,
      v.sku AS variant_sku,
      v.options_values AS variant_options,
      o.order_no AS customer_order_no,
      COALESCE(poi.snapshot_name, ols.snapshot_name) AS snapshot_name,
      COALESCE(poi.snapshot_sku, ols.snapshot_sku) AS snapshot_sku,
      COALESCE(poi.snapshot_specs, ols.snapshot_specs) AS snapshot_specs,
      COALESCE(poi.snapshot_image, ols.snapshot_image) AS snapshot_image,
      COALESCE(
        CASE WHEN json_valid(poi.snapshot_specs) THEN json_extract(poi.snapshot_specs, '$.brand') END,
        CASE WHEN json_valid(ols.snapshot_specs) THEN json_extract(ols.snapshot_specs, '$.brand') END
      ) AS snapshot_brand,
      COALESCE(pr.receipt_count, 0) AS receipt_count,
      pr.last_received_at AS last_received_at
    FROM purchase_order_items poi
    LEFT JOIN products p ON poi.product_id = p.id
    LEFT JOIN product_variants v ON poi.variant_id = v.id
    LEFT JOIN orders o ON poi.pre_order_id = o.id
    LEFT JOIN (
      SELECT
        order_id,
        product_id,
        variant_id,
        MAX(snapshot_name) AS snapshot_name,
        MAX(snapshot_sku) AS snapshot_sku,
        MAX(snapshot_specs) AS snapshot_specs,
        MAX(snapshot_image) AS snapshot_image
      FROM order_lines
      WHERE order_id IN (
        SELECT pre_order_id
        FROM purchase_order_items
        WHERE po_id = ? AND pre_order_id IS NOT NULL
      )
      GROUP BY order_id, product_id, variant_id
    ) ols ON ols.order_id = poi.pre_order_id
      AND ols.product_id = poi.product_id
      AND ols.variant_id = poi.variant_id
    LEFT JOIN (
      SELECT
        purchase_order_item_id,
        COUNT(*) AS receipt_count,
        MAX(received_at) AS last_received_at
      FROM purchase_receipts
      WHERE purchase_order_id = ?
      GROUP BY purchase_order_item_id
    ) pr ON pr.purchase_order_item_id = poi.id
    WHERE poi.po_id = ?
    ORDER BY poi.created_at ASC
    LIMIT 2000
  `
      )
      .bind(id, id, id)
      .all(),
    db
      .prepare(
        `
    SELECT
      pr.*,
      p.name AS product_name,
      p.brand AS product_brand,
      p.spu AS product_sku,
      p.images AS product_images,
      v.sku AS variant_sku,
      v.options_values AS variant_options,
      COALESCE(poi_item.snapshot_name, ol.snapshot_name) AS snapshot_name,
      COALESCE(poi_item.snapshot_sku, ol.snapshot_sku) AS snapshot_sku,
      COALESCE(poi_item.snapshot_specs, ol.snapshot_specs) AS snapshot_specs,
      COALESCE(poi_item.snapshot_image, ol.snapshot_image) AS snapshot_image,
      COALESCE(
        CASE WHEN json_valid(poi_item.snapshot_specs) THEN json_extract(poi_item.snapshot_specs, '$.brand') END,
        CASE WHEN json_valid(ol.snapshot_specs) THEN json_extract(ol.snapshot_specs, '$.brand') END
      ) AS snapshot_brand,
      COALESCE(rr.reversed_qty, 0) AS reversed_qty,
      COALESCE(rr.reversal_count, 0) AS reversal_count,
      rr.last_reversed_at AS last_reversed_at
    FROM purchase_receipts pr
    LEFT JOIN products p ON p.id = pr.product_id
    LEFT JOIN product_variants v ON v.id = pr.variant_id
    LEFT JOIN purchase_order_items poi_item ON poi_item.id = pr.purchase_order_item_id
    LEFT JOIN order_lines ol ON ol.id = pr.order_line_id
    LEFT JOIN (
      SELECT
        original_receipt_id,
        COALESCE(SUM(reversal_qty), 0) AS reversed_qty,
        COUNT(*) AS reversal_count,
        MAX(created_at) AS last_reversed_at
      FROM purchase_receipt_reversals
      WHERE purchase_order_id = ?
      GROUP BY original_receipt_id
    ) rr ON rr.original_receipt_id = pr.id
    WHERE pr.purchase_order_id = ?
    ORDER BY pr.received_at DESC, pr.created_at DESC
    LIMIT 2000
  `
      )
      .bind(id, id)
      .all(),
  ]);

  const items = itemsResult?.results || [];
  const receipts = receiptsResult?.results || [];

  const poItems = items.map((item) => {
    const mapped = mapPurchaseOrderSnapshotFields(item);
    return {
      ...mapped,
      quantity: toNumber(item.quantity),
      received_qty: toNumber(item.received_qty),
      cancelled_qty: toNumber(item.cancelled_qty),
      receipt_count: toNumber(item.receipt_count),
    };
  });

  const receiptRows = receipts.map((receipt) => {
    const mapped = mapPurchaseOrderSnapshotFields(receipt);
    const normalizedReceipt = normalizePurchaseOrderProgress({
      ...mapped,
      received_qty: toNumber(receipt.received_qty),
    });
    const reversedQty = toNumber(receipt.reversed_qty);
    const receivedQty = toNumber(receipt.received_qty);
    return {
      ...normalizedReceipt,
      reversed_qty: reversedQty,
      reversal_count: toNumber(receipt.reversal_count),
      last_reversed_at: toNumber(receipt.last_reversed_at),
      available_reversal_qty: Math.max(receivedQty - reversedQty, 0),
      is_reversed: reversedQty > 0 || toNumber(receipt.reversal_count) > 0,
    };
  });

  return {
    ...po,
    ...summarizePurchaseOrderItems(poItems),
    items: poItems,
    receipts: receiptRows,
  };
}

export async function listPurchaseOrders({ db, filters = {} }) {
  const { status, search = '', page = 1, limit = 20 } = filters;
  const {
    page: safePage,
    limit: safeLimit,
    offset,
  } = parseRepoPagination({ page, limit }, { defaultPage: 1, defaultLimit: 20, maxLimit: 100 });

  let where = '1=1';
  const params = [];

  if (status) {
    where += ' AND status = ?';
    params.push(status);
  }
  if (search) {
    where += ` AND (po_no LIKE ? ${LIKE_ESCAPE_CLAUSE} OR remark LIKE ? ${LIKE_ESCAPE_CLAUSE})`;
    const like = buildContainsPattern(String(search).trim());
    params.push(like, like);
  }

  // count 和 list 查询无依赖关系，并行执行
  const [countResult, { results }] = await Promise.all([
    db
      .prepare(`SELECT COUNT(*) as total FROM purchase_orders WHERE ${where}`)
      .bind(...params)
      .first(),
    db
      .prepare(
        `
      WITH paged_po AS (
        SELECT *
        FROM purchase_orders
        WHERE ${where}
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?
      ),
      agg AS (
        SELECT
          po_id,
          COUNT(*) AS item_count,
          COALESCE(SUM(quantity), 0) AS ordered_qty,
          COALESCE(SUM(received_qty), 0) AS received_qty,
          COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty,
          COALESCE(SUM(MAX(quantity - received_qty - cancelled_qty, 0)), 0) AS outstanding_qty,
          COALESCE(SUM(quantity * unit_cost), 0) AS total_goods_cost
        FROM purchase_order_items
        WHERE po_id IN (SELECT id FROM paged_po)
        GROUP BY po_id
      )
      SELECT po.*,
        COALESCE(agg.item_count, 0) AS item_count,
        COALESCE(agg.ordered_qty, 0) AS ordered_qty,
        COALESCE(agg.received_qty, 0) AS received_qty,
        COALESCE(agg.cancelled_qty, 0) AS cancelled_qty,
        COALESCE(agg.outstanding_qty, 0) AS outstanding_qty,
        COALESCE(agg.total_goods_cost, 0) AS total_goods_cost,
        CASE
          WHEN COALESCE(agg.ordered_qty, 0) > 0 AND COALESCE(agg.cancelled_qty, 0) >= COALESCE(agg.ordered_qty, 0) THEN 'cancelled'
          WHEN COALESCE(agg.ordered_qty, 0) > 0 AND COALESCE(agg.outstanding_qty, 0) <= 0 THEN 'received'
          WHEN COALESCE(agg.received_qty, 0) > 0 THEN 'partially_received'
          ELSE 'open'
        END AS display_status
      FROM paged_po po
      LEFT JOIN agg ON agg.po_id = po.id
      ORDER BY po.created_at DESC, po.id DESC
    `
      )
      .bind(...params, safeLimit, offset)
      .all(),
  ]);

  return {
    items: results.map((row) => normalizePurchaseOrderProgress(row)),
    total: countResult?.total || 0,
    page: safePage,
    limit: safeLimit,
  };
}

export async function getPurchaseOrderItemsForAllocation({ db, poId }) {
  const { results } = await db
    .prepare(
      `
    SELECT poi.*,
      COALESCE(vagg.min_cost_price, 0) AS product_cost_price,
      v.cost_price AS variant_cost_price
    FROM purchase_order_items poi
    LEFT JOIN products p ON poi.product_id = p.id
    LEFT JOIN product_variants v ON poi.variant_id = v.id
    LEFT JOIN (
      SELECT product_id, MIN(COALESCE(cost_price, 0)) AS min_cost_price
      FROM product_variants
      WHERE product_id IN (
        SELECT DISTINCT product_id
        FROM purchase_order_items
        WHERE po_id = ? AND product_id IS NOT NULL
      )
      GROUP BY product_id
    ) vagg ON vagg.product_id = p.id
    WHERE poi.po_id = ?
    ORDER BY poi.created_at ASC, poi.id ASC
    LIMIT 2000
  `
    )
    .bind(poId, poId)
    .all();
  return results;
}

export async function listActivePurchaseOrders({ db, limit = 5 }) {
  const safeLimit = Math.min(Math.max(1, Math.trunc(Number(limit) || 5)), 100);
  const { results = [] } = await db
    .prepare(
      `
    WITH active_po AS (
      SELECT id, po_no, status, remark, created_at, updated_at
      FROM purchase_orders
      WHERE status IN ('draft', 'ordered', 'shipping', 'arrived')
      ORDER BY
        CASE status
          WHEN 'arrived' THEN 1
          WHEN 'draft' THEN 2
          WHEN 'shipping' THEN 3
          WHEN 'ordered' THEN 4
          ELSE 9
        END ASC,
        updated_at DESC,
        id DESC
      LIMIT ?
    ),
    agg AS (
      SELECT
        po_id,
        COUNT(*) AS item_count,
        COUNT(DISTINCT pre_order_id) AS linked_order_count,
        COALESCE(SUM(quantity), 0) AS ordered_qty,
        COALESCE(SUM(received_qty), 0) AS received_qty,
        COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty,
        COALESCE(SUM(MAX(quantity - received_qty - cancelled_qty, 0)), 0) AS outstanding_qty
      FROM purchase_order_items
      WHERE po_id IN (SELECT id FROM active_po)
      GROUP BY po_id
    )
    SELECT
      po.id,
      po.po_no,
      po.status,
      po.remark,
      po.created_at,
      po.updated_at,
      COALESCE(agg.item_count, 0) AS item_count,
      COALESCE(agg.linked_order_count, 0) AS linked_order_count,
      COALESCE(agg.ordered_qty, 0) AS ordered_qty,
      COALESCE(agg.received_qty, 0) AS received_qty,
      COALESCE(agg.cancelled_qty, 0) AS cancelled_qty,
      COALESCE(agg.outstanding_qty, 0) AS outstanding_qty
    FROM active_po po
    LEFT JOIN agg ON agg.po_id = po.id
    ORDER BY
      CASE po.status
        WHEN 'arrived' THEN 1
        WHEN 'draft' THEN 2
        WHEN 'shipping' THEN 3
        WHEN 'ordered' THEN 4
        ELSE 9
      END ASC,
      po.updated_at DESC,
      po.id DESC
  `
    )
    .bind(safeLimit)
    .all();

  return results.map((row) => ({
    id: row.id,
    poNo: row.po_no,
    status: row.status,
    remark: row.remark || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    itemCount: Number(row.item_count || 0),
    linkedOrderCount: Number(row.linked_order_count || 0),
    orderedQty: Number(row.ordered_qty || 0),
    receivedQty: Number(row.received_qty || 0),
    cancelledQty: Number(row.cancelled_qty || 0),
    outstandingQty: Number(row.outstanding_qty || 0),
  }));
}

export async function getPurchaseOrderStats({ db }) {
  const result = await db
    .prepare(
      `
    SELECT
      COUNT(*) AS total,
      COUNT(CASE WHEN po.status = 'draft' THEN 1 END) AS draft_count,
      COUNT(CASE WHEN po.status = 'ordered' THEN 1 END) AS ordered_count,
      COUNT(CASE WHEN po.status = 'shipping' THEN 1 END) AS shipping_count,
      COUNT(CASE WHEN po.status = 'arrived' THEN 1 END) AS arrived_count,
      COUNT(CASE WHEN po.status = 'completed' THEN 1 END) AS completed_count,
      COALESCE(SUM(CASE WHEN po.status = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_count,
      -- R11（发现 12）& P2-11：单次聚合排除 draft/cancelled 的采购明细（消除 4 次重复全扫）
      COALESCE(MAX(item_stats.ordered_qty), 0) AS ordered_qty,
      COALESCE(MAX(item_stats.received_qty), 0) AS received_qty,
      COALESCE(MAX(item_stats.cancelled_qty), 0) AS cancelled_qty,
      COALESCE(MAX(item_stats.outstanding_qty), 0) AS outstanding_qty
    FROM purchase_orders po
    LEFT JOIN (
      SELECT
        COALESCE(SUM(poi.quantity), 0) AS ordered_qty,
        COALESCE(SUM(poi.received_qty), 0) AS received_qty,
        COALESCE(SUM(poi.cancelled_qty), 0) AS cancelled_qty,
        COALESCE(SUM(MAX(poi.quantity - poi.received_qty - poi.cancelled_qty, 0)), 0) AS outstanding_qty
      FROM purchase_order_items poi
      JOIN purchase_orders po2 ON po2.id = poi.po_id
      WHERE po2.status NOT IN ('draft', 'cancelled')
    ) item_stats ON 1 = 1
  `
    )
    .first();
  const normalized = normalizePurchaseOrderProgress(result || {});
  return {
    ...normalized,
    total: Number(result?.total || 0),
    draft_count: Number(result?.draft_count || 0),
    ordered_count: Number(result?.ordered_count || 0),
    shipping_count: Number(result?.shipping_count || 0),
    arrived_count: Number(result?.arrived_count || 0),
    completed_count: Number(result?.completed_count || 0),
    cancelled_count: Number(result?.cancelled_count || 0),
  };
}

/**
 * 仪表盘采购单单 SQL 合并查询（将 getPurchaseOrderStats + listActivePurchaseOrders 2 次扫描压为 1 次）。
 */
export async function getPurchaseOrderDashboardOverview({ db, activeLimit = 5 }) {
  const safeLimit = Math.min(Math.max(1, Math.trunc(Number(activeLimit) || 5)), 100);
  const { results = [] } = await db
    .prepare(
      `
    WITH po_item_agg AS MATERIALIZED (
      SELECT
        po_id,
        COUNT(*) AS item_count,
        COUNT(DISTINCT pre_order_id) AS linked_order_count,
        COALESCE(SUM(quantity), 0) AS ordered_qty,
        COALESCE(SUM(received_qty), 0) AS received_qty,
        COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty,
        COALESCE(SUM(MAX(quantity - received_qty - cancelled_qty, 0)), 0) AS outstanding_qty
      FROM purchase_order_items
      GROUP BY po_id
    )
    SELECT
      'stats' AS row_type,
      COUNT(*) AS total,
      COUNT(CASE WHEN po.status = 'draft' THEN 1 END) AS draft_count,
      COUNT(CASE WHEN po.status = 'ordered' THEN 1 END) AS ordered_count,
      COUNT(CASE WHEN po.status = 'shipping' THEN 1 END) AS shipping_count,
      COUNT(CASE WHEN po.status = 'arrived' THEN 1 END) AS arrived_count,
      COUNT(CASE WHEN po.status = 'completed' THEN 1 END) AS completed_count,
      COALESCE(SUM(CASE WHEN po.status = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_count,
      COALESCE(SUM(CASE WHEN po.status NOT IN ('draft', 'cancelled') THEN COALESCE(agg.ordered_qty, 0) ELSE 0 END), 0) AS ordered_qty,
      COALESCE(SUM(CASE WHEN po.status NOT IN ('draft', 'cancelled') THEN COALESCE(agg.received_qty, 0) ELSE 0 END), 0) AS received_qty,
      COALESCE(SUM(CASE WHEN po.status NOT IN ('draft', 'cancelled') THEN COALESCE(agg.cancelled_qty, 0) ELSE 0 END), 0) AS cancelled_qty,
      COALESCE(SUM(CASE WHEN po.status NOT IN ('draft', 'cancelled') THEN COALESCE(agg.outstanding_qty, 0) ELSE 0 END), 0) AS outstanding_qty,
      NULL AS id,
      NULL AS po_no,
      NULL AS status,
      NULL AS remark,
      NULL AS created_at,
      NULL AS updated_at,
      NULL AS item_count,
      NULL AS linked_order_count,
      0 AS sort_rank
    FROM purchase_orders po
    LEFT JOIN po_item_agg agg ON agg.po_id = po.id
    UNION ALL
    SELECT
      'active' AS row_type,
      NULL, NULL, NULL, NULL, NULL, NULL, NULL,
      ordered_qty, received_qty, cancelled_qty, outstanding_qty,
      id, po_no, status, remark, created_at, updated_at,
      item_count, linked_order_count,
      sort_rank
    FROM (
      SELECT
        po.id,
        po.po_no,
        po.status,
        po.remark,
        po.created_at,
        po.updated_at,
        COALESCE(agg.item_count, 0) AS item_count,
        COALESCE(agg.linked_order_count, 0) AS linked_order_count,
        COALESCE(agg.ordered_qty, 0) AS ordered_qty,
        COALESCE(agg.received_qty, 0) AS received_qty,
        COALESCE(agg.cancelled_qty, 0) AS cancelled_qty,
        COALESCE(agg.outstanding_qty, 0) AS outstanding_qty,
        ROW_NUMBER() OVER (
          ORDER BY
            CASE po.status
              WHEN 'arrived' THEN 1
              WHEN 'draft' THEN 2
              WHEN 'shipping' THEN 3
              WHEN 'ordered' THEN 4
              ELSE 9
            END ASC,
            po.updated_at DESC,
            po.id DESC
        ) AS sort_rank
      FROM purchase_orders po
      LEFT JOIN po_item_agg agg ON agg.po_id = po.id
      WHERE po.status IN ('draft', 'ordered', 'shipping', 'arrived')
      ORDER BY
        CASE po.status
          WHEN 'arrived' THEN 1
          WHEN 'draft' THEN 2
          WHEN 'shipping' THEN 3
          WHEN 'ordered' THEN 4
          ELSE 9
        END ASC,
        po.updated_at DESC,
        po.id DESC
      LIMIT ?
    )
  `
    )
    .bind(safeLimit)
    .all();

  let statsRow = null;
  const activeRows = [];
  for (const row of results) {
    if (row.row_type === 'stats') {
      statsRow = row;
    } else if (row.row_type === 'active') {
      activeRows.push(row);
    }
  }
  activeRows.sort((a, b) => Number(a.sort_rank || 0) - Number(b.sort_rank || 0));

  const normalized = normalizePurchaseOrderProgress({
    total: statsRow?.total,
    draft_count: statsRow?.draft_count,
    ordered_count: statsRow?.ordered_count,
    shipping_count: statsRow?.shipping_count,
    arrived_count: statsRow?.arrived_count,
    completed_count: statsRow?.completed_count,
    cancelled_count: statsRow?.cancelled_count,
    ordered_qty: statsRow?.ordered_qty,
    received_qty: statsRow?.received_qty,
    cancelled_qty: statsRow?.cancelled_qty,
    outstanding_qty: statsRow?.outstanding_qty,
  });
  return {
    stats: {
      ...normalized,
      total: Number(statsRow?.total || 0),
      draft_count: Number(statsRow?.draft_count || 0),
      ordered_count: Number(statsRow?.ordered_count || 0),
      shipping_count: Number(statsRow?.shipping_count || 0),
      arrived_count: Number(statsRow?.arrived_count || 0),
      completed_count: Number(statsRow?.completed_count || 0),
      cancelled_count: Number(statsRow?.cancelled_count || 0),
    },
    activeOrders: activeRows.map((row) => ({
      id: row.id,
      poNo: row.po_no,
      status: row.status,
      remark: row.remark || '',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      itemCount: Number(row.item_count || 0),
      linkedOrderCount: Number(row.linked_order_count || 0),
      orderedQty: Number(row.ordered_qty || 0),
      receivedQty: Number(row.received_qty || 0),
      cancelledQty: Number(row.cancelled_qty || 0),
      outstandingQty: Number(row.outstanding_qty || 0),
    })),
  };
}
