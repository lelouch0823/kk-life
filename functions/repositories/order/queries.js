/**
 * 订单查询操作 (Order Queries)
 * ============================
 *
 * 封装所有订单相关的 SELECT 查询
 *
 * @module repositories/order/queries
 */

import { parseRepoPagination } from '../../api/utils/pagination.js';
import { expandOrderStatusFilter } from '../../api/utils/constants.js';
import { query, queryFirst } from '../../lib/db/query.js';
import { ORDER_STATUS_PRIORITY_CASE } from '../../lib/db/order-sort-sql.js';
import { checkFtsTable, sanitizeFts5Query } from '../../api/utils/fts.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../../api/utils/like.js';
import { mapOrderDetail, mapOrderListItem } from './helpers.js';
import { ORDER_PAYLOADS_JOIN_SQL, ORDER_PAYLOADS_SELECT_SQL } from './payloads.js';
import {
  ORDER_SUMMARY_PROJECTION_JOIN,
  ORDER_SUMMARY_PRODUCT_SEARCH_SQL,
  appendOrderSummaryDeliveryStatusFilter,
  appendOrderSummaryProgressStatusFilter,
} from './summary-projection.js';

/**
 * 重置 FTS 缓存（仅测试用，代理到共享缓存）
 */
export { clearFtsCache as _resetFtsCache } from '../../api/utils/fts.js';

async function findOrderLines(db, orderId) {
  const { results } = await query(
    db,
    `
      SELECT
          ol.id, ol.order_id, ol.product_id, ol.variant_id,
          ol.snapshot_name, ol.snapshot_image,
          ol.ordered_qty, ol.procured_qty, ol.received_qty, ol.reserved_qty,
          ol.shipped_qty, COALESCE(orq.returned_qty, 0) AS returned_qty, ol.cancelled_qty, ol.display_status,
          ol.created_at, ol.updated_at
      FROM order_lines ol
      LEFT JOIN (
          SELECT
              r.order_line_id,
              COALESCE(SUM(r.quantity), 0) AS returned_qty
          FROM order_returns r
          WHERE r.status != 'cancelled'
            AND r.order_line_id IN (SELECT id FROM order_lines WHERE order_id = ?)
          GROUP BY r.order_line_id
      ) orq ON orq.order_line_id = ol.id
      WHERE ol.order_id = ?
      ORDER BY ol.created_at ASC
      `,
    [orderId, orderId],
    { label: 'order.find.lines' }
  );

  return results || [];
}

/**
 * 批量查询订单行绑定变体的实时可用库存（B-P1-3）
 * - 使用单参数 `json_each(?)` 规避 D1 100 绑定参数上限；
 * - 存在 `inventory_balances` 记录时严格以 `ib.available`（缺失时用 `MAX(on_hand - reserved, 0)`）为准，
 *   绝不因 `available === 0` 回退至旧 `product_variants.stock_quantity`；
 * - 仅在尚无 `inventory_balances` 记录时回退至 `product_variants.stock_quantity`；
 * - 精准保留 `0`，未入库/已删变体不写入 Map（由调用方映射为 `null`）。
 *
 * @param {D1Database} db
 * @param {string[]} variantIds
 * @returns {Promise<Map<string, number>>}
 */
export async function loadVariantAvailableStockMap(db, variantIds = []) {
  const stockMap = new Map();
  if (!db || typeof db.prepare !== 'function' || !Array.isArray(variantIds)) {
    return stockMap;
  }

  const uniqueIds = [...new Set(variantIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (uniqueIds.length === 0) {
    return stockMap;
  }

  const { results } = await query(
    db,
    `
      SELECT
          pv.id AS variant_id,
          CASE
              WHEN ib.variant_id IS NOT NULL THEN COALESCE(
                  ib.available,
                  MAX(COALESCE(ib.on_hand, 0) - COALESCE(ib.reserved, 0), 0)
              )
              ELSE MAX(COALESCE(pv.stock_quantity, 0), 0)
          END AS available_stock
      FROM product_variants pv
      LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
      WHERE pv.id IN (SELECT value FROM json_each(?))
      `,
    [JSON.stringify(uniqueIds)],
    { label: 'order.lines.availableStock' }
  );

  for (const row of results || []) {
    const variantId = row?.variant_id;
    if (!variantId) continue;
    const raw = row?.available_stock;
    if (raw === null || raw === undefined) continue;
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      stockMap.set(variantId, Math.max(0, Math.trunc(parsed)));
    }
  }

  return stockMap;
}

/**
 * 根据 ID 获取订单详情
 * @param {D1Database} db
 * @param {string} id
 * @returns {Promise<Object|null>}
 */
async function findOrderDetailById(db, id, { activeOnly = false, label = 'order.findById' } = {}) {
  const order = await queryFirst(
    db,
    `
      SELECT
             o.id, o.order_no, o.salesperson_id, o.customer_id, o.store_id, o.store_name_snapshot, o.product_id, o.variant_id, o.quantity,
             ${ORDER_PAYLOADS_SELECT_SQL},
             o.status, o.procurement_status, o.fulfillment_status, o.delivery_status,
             o.delivered_at, o.delivered_by, o.delivery_note,
             o.main_image_id, o.unread_by_admin, o.unread_by_sales, o.created_at, o.updated_at,
             o.archived_at, o.archived_by,
             f.storage_key as main_image_key, f.blurhash as main_image_blurhash,
             c.name as customer_name, c.company as customer_company, c.phone as customer_phone
      FROM orders o
      ${ORDER_PAYLOADS_JOIN_SQL}
      LEFT JOIN files f ON o.main_image_id = f.id AND (f.is_deleted IS NULL OR f.is_deleted = 0)
      LEFT JOIN customers c ON o.customer_id = c.id
      WHERE o.id = ?${activeOnly ? ' AND o.archived_at IS NULL' : ''}
      `,
    [id],
    { label }
  );

  if (!order) return null;

  const lines = await findOrderLines(db, id);
  return mapOrderDetail({
    ...order,
    lines,
  });
}

export async function findById(db, id) {
  return findOrderDetailById(db, id, { label: 'order.findById' });
}

export async function findActiveById(db, id) {
  return findOrderDetailById(db, id, {
    activeOnly: true,
    label: 'order.findActiveById',
  });
}

/**
 * 根据 ID 和销售员 ID 获取订单（权限校验）
 * @param {D1Database} db
 * @param {string} id
 * @param {string} salespersonId
 * @returns {Promise<Object|null>}
 */
export async function findByIdAndSalesperson(db, id, salespersonId) {
  const order = await queryFirst(
    db,
    `
      SELECT
             o.id, o.order_no, o.salesperson_id, o.customer_id, o.store_id, o.store_name_snapshot, o.product_id, o.variant_id, o.quantity,
             ${ORDER_PAYLOADS_SELECT_SQL},
             o.status, o.procurement_status, o.fulfillment_status, o.delivery_status,
             o.delivered_at, o.delivered_by, o.delivery_note,
             o.main_image_id, o.unread_by_admin, o.unread_by_sales, o.created_at, o.updated_at,
             o.archived_at, o.archived_by,
             f.storage_key as main_image_key, f.blurhash as main_image_blurhash,
             c.name as customer_name, c.company as customer_company, c.phone as customer_phone
      FROM orders o
      ${ORDER_PAYLOADS_JOIN_SQL}
      LEFT JOIN files f ON o.main_image_id = f.id AND (f.is_deleted IS NULL OR f.is_deleted = 0)
      LEFT JOIN customers c ON o.customer_id = c.id
      WHERE o.id = ? AND o.salesperson_id = ? AND o.archived_at IS NULL
      `,
    [id, salespersonId],
    { label: 'order.findByIdAndSalesperson' }
  );

  if (!order) return null;

  const lines = await findOrderLines(db, id);
  return mapOrderDetail({
    ...order,
    lines,
  });
}

/**
 * 获取超时未处理订单 (状态为 pending 且创建时间早于阈值)
 * @param {D1Database} db
 * @param {number} thresholdTimestamp
 * @returns {Promise<Array<Object>>}
 */
export async function findStalePending(db, thresholdTimestamp, { limit = 500 } = {}) {
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit) || 500), 1), 2000);
  const { results } = await query(
    db,
    `
      SELECT o.id, o.order_no, o.salesperson_id, o.status, o.created_at
      FROM orders o
      WHERE o.status = 'pending'
        AND o.archived_at IS NULL
        AND o.created_at < ?
      ORDER BY o.created_at ASC
      LIMIT ?
      `,
    [thresholdTimestamp, safeLimit],
    { label: 'order.findStalePending' }
  );

  return results;
}

/**
 * 获取临近交期订单（直接使用 sidecar deadline_date）
 * @param {D1Database} db
 * @param {string} startDate
 * @param {string} endDate
 * @returns {Promise<Array<Object>>}
 */
export async function findApproachingDeadline(db, startDate, endDate, { limit = 1000 } = {}) {
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit) || 1000), 1), 5000);
  const { results } = await query(
    db,
    `
      SELECT o.id, o.order_no, o.salesperson_id, o.deadline_date
      FROM orders o
      WHERE o.status IN ('confirmed', 'production', 'shipping', 'arrived')
        AND o.archived_at IS NULL
        AND o.deadline_date IS NOT NULL
        AND o.deadline_date BETWEEN ? AND ?
      ORDER BY o.deadline_date ASC, o.created_at ASC
      LIMIT ?
      `,
    [startDate, endDate, safeLimit],
    { label: 'order.findApproachingDeadline' }
  );

  return results || [];
}

/**
 * 销售员订单列表（带 SOTA 多级排序）
 * @param {D1Database} db
 * @param {string} salespersonId
 * @param {Object} options
 * @returns {Promise<Object>}
 */
export async function listBySalesperson(
  db,
  salespersonId,
  { status, search, page = 1, limit = 20 } = {}
) {
  const {
    page: safePage,
    limit: safeLimit,
    offset,
  } = parseRepoPagination({ page, limit }, { defaultPage: 1, defaultLimit: 20, maxLimit: 100 });

  let where = 'WHERE o.salesperson_id = ? AND o.archived_at IS NULL';
  const params = [salespersonId];

  const statusValues = expandOrderStatusFilter(status);
  if (statusValues.length === 1) {
    where += ' AND o.status = ?';
    params.push(statusValues[0]);
  } else if (statusValues.length > 1) {
    where += ` AND o.status IN (${statusValues.map(() => '?').join(', ')})`;
    params.push(...statusValues);
  }

  if (search) {
    // 优先使用 FTS5 全文搜索（O(logN)），不可用时降级为 LIKE（O(N)）
    const hasFts = await checkFtsTable(db, 'orders_fts');
    if (hasFts) {
      const sanitized = sanitizeFts5Query(search);
      if (sanitized) {
        where += ' AND o.rowid IN (SELECT rowid FROM orders_fts WHERE orders_fts MATCH ?)';
        params.push(`"${sanitized}"*`);
      }
    } else {
      where += ` AND (o.order_no LIKE ? ${LIKE_ESCAPE_CLAUSE} OR o.summary_name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR o.summary_brand LIKE ? ${LIKE_ESCAPE_CLAUSE} OR o.summary_sku LIKE ? ${LIKE_ESCAPE_CLAUSE})`;
      const like = buildContainsPattern(search);
      params.push(like, like, like, like);
    }
  }

  // P-H2 配套：销售端筛选全部只引用 o.*（status/search/FTS 均不涉及投影列），
  // COUNT 无需 join 投影表——1:1 join 使结果不变，只是白白多扫一张表
  const countResult = await queryFirst(
    db,
    `SELECT COUNT(*) as total FROM orders o ${where}`,
    params,
    { label: 'order.listBySalesperson.count' }
  );

  const listSql = `
      SELECT
          o.id, o.order_no, o.summary_name, o.summary_brand, o.summary_sku, o.status, o.procurement_status, o.fulfillment_status, o.delivery_status,
          o.product_id, o.variant_id, o.quantity,
          order_summary.display_status as display_status,
          order_summary.ordered_qty as line_ordered_qty,
          order_summary.shipped_qty as line_shipped_qty,
          order_summary.returned_qty as line_returned_qty,
          order_summary.cancelled_qty as line_cancelled_qty,
          order_summary.snapshot_name as snapshot_name,
          o.unread_by_sales as is_unread,
          o.main_image_id, o.created_at, o.updated_at,
          f.storage_key as main_image_key, f.blurhash as main_image_blurhash,
          ${ORDER_STATUS_PRIORITY_CASE} as status_priority
      FROM orders o
      ${ORDER_SUMMARY_PROJECTION_JOIN}
      LEFT JOIN files f ON o.main_image_id = f.id AND (f.is_deleted IS NULL OR f.is_deleted = 0)
      ${where}
      ORDER BY
          o.unread_by_sales DESC,
          status_priority ASC,
          o.created_at DESC
      LIMIT ? OFFSET ?
      `;

  const { results } = await query(db, listSql, [...params, safeLimit, offset], {
    label: 'order.listBySalesperson.list',
  });

  return {
    items: results.map(mapOrderListItem),
    total: countResult.total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(countResult.total / safeLimit),
  };
}

/**
 * 管理端订单列表（带筛选和 SOTA 多级排序）
 * @param {D1Database} db
 * @param {Object} options
 * @returns {Promise<Object>}
 */
export async function listForAdmin(
  db,
  {
    salespersonId,
    customerId,
    status,
    procurementStatus,
    deliveryStatus,
    search,
    startTime,
    endTime,
    includeArchived = false,
    archivedOnly = false,
    storeIds = null,
    page = 1,
    limit = 20,
  } = {}
) {
  const {
    page: safePage,
    limit: safeLimit,
    offset,
  } = parseRepoPagination({ page, limit }, { defaultPage: 1, defaultLimit: 20, maxLimit: 100 });

  if (Array.isArray(storeIds) && storeIds.length === 0) {
    return {
      items: [],
      total: 0,
      page: safePage,
      limit: safeLimit,
      totalPages: 0,
    };
  }

  let whereClause = '1=1';
  const bindParams = [];

  if (Array.isArray(storeIds)) {
    const scopedStores = [...new Set(storeIds.filter(Boolean))];
    if (scopedStores.length === 0) {
      return { items: [], total: 0, page: safePage, limit: safeLimit, totalPages: 0 };
    }
    whereClause += ' AND o.store_id IN (SELECT value FROM json_each(?))';
    bindParams.push(JSON.stringify(scopedStores));
  }

  // 归档过滤：默认只显示未归档订单
  if (archivedOnly) {
    whereClause += ' AND o.archived_at IS NOT NULL';
  } else if (!includeArchived) {
    whereClause += ' AND o.archived_at IS NULL';
  }

  if (salespersonId) {
    whereClause += ' AND o.salesperson_id = ?';
    bindParams.push(salespersonId);
  }
  if (customerId) {
    whereClause += ' AND o.customer_id = ?';
    bindParams.push(customerId);
  }
  const statusValues = expandOrderStatusFilter(status);
  if (statusValues.length === 1) {
    whereClause += ' AND o.status = ?';
    bindParams.push(statusValues[0]);
  } else if (statusValues.length > 1) {
    whereClause += ` AND o.status IN (${statusValues.map(() => '?').join(', ')})`;
    bindParams.push(...statusValues);
  }
  // 计数是否引用投影列或客户表：procurementStatus/deliveryStatus/LIKE 搜索依赖
  // order_summary，关键词搜索兼容客户名依赖 customers；未引用时 COUNT 跳过对应 1:1 join
  let countUsesProjection = false;
  let countUsesCustomers = false;

  if (procurementStatus) {
    whereClause = appendOrderSummaryProgressStatusFilter(
      whereClause,
      bindParams,
      procurementStatus
    );
    countUsesProjection = true;
  }
  if (deliveryStatus) {
    whereClause = appendOrderSummaryDeliveryStatusFilter(whereClause, bindParams, deliveryStatus);
    countUsesProjection = true;
  }
  if (startTime > 0) {
    whereClause += ' AND o.created_at >= ?';
    bindParams.push(startTime);
  }
  if (endTime > 0) {
    whereClause += ' AND o.created_at <= ?';
    bindParams.push(endTime);
  }
  const trimmedSearch = typeof search === 'string' ? search.trim() : '';
  if (trimmedSearch) {
    // 优先使用 FTS5 全文搜索（O(logN)），不可用时降级为 LIKE（O(N)）；同时兼容按客户名 c.name 检索
    const hasFts = await checkFtsTable(db, 'orders_fts');
    const searchLike = buildContainsPattern(trimmedSearch);
    if (hasFts) {
      const sanitized = sanitizeFts5Query(trimmedSearch);
      if (sanitized) {
        whereClause += ` AND (o.rowid IN (SELECT rowid FROM orders_fts WHERE orders_fts MATCH ?) OR o.customer_id IN (SELECT id FROM customers WHERE name LIKE ? ${LIKE_ESCAPE_CLAUSE}))`;
        bindParams.push(`"${sanitized}"*`, searchLike);
      } else {
        whereClause += ` AND (${ORDER_SUMMARY_PRODUCT_SEARCH_SQL} OR c.name LIKE ? ${LIKE_ESCAPE_CLAUSE})`;
        bindParams.push(searchLike, searchLike, searchLike, searchLike, searchLike, searchLike);
        countUsesProjection = true;
        countUsesCustomers = true;
      }
    } else {
      whereClause += ` AND (${ORDER_SUMMARY_PRODUCT_SEARCH_SQL} OR c.name LIKE ? ${LIKE_ESCAPE_CLAUSE})`;
      bindParams.push(searchLike, searchLike, searchLike, searchLike, searchLike, searchLike);
      countUsesProjection = true;
      countUsesCustomers = true;
    }
  }

  const countJoins = [];
  if (countUsesProjection) {
    countJoins.push(ORDER_SUMMARY_PROJECTION_JOIN.trim());
  }
  if (countUsesCustomers) {
    countJoins.push('LEFT JOIN customers c ON o.customer_id = c.id');
  }
  const countFrom =
    countJoins.length > 0 ? `FROM orders o ${countJoins.join(' ')}` : 'FROM orders o';
  const countResult = await queryFirst(
    db,
    `SELECT COUNT(*) as total ${countFrom} WHERE ${whereClause}`,
    bindParams,
    { label: 'order.listForAdmin.count' }
  );

  const listSql = `
      SELECT
          o.id, o.order_no, o.salesperson_id, o.customer_id, o.store_id, o.store_name_snapshot, o.summary_name, o.summary_brand, o.summary_sku, o.status, o.procurement_status, o.fulfillment_status, o.delivery_status, o.product_id, o.variant_id, o.quantity,
          o.archived_at, o.archived_by,
          order_summary.display_status as display_status,
          order_summary.ordered_qty as line_ordered_qty,
          order_summary.shipped_qty as line_shipped_qty,
          order_summary.returned_qty as line_returned_qty,
          order_summary.cancelled_qty as line_cancelled_qty,
          order_summary.snapshot_name as snapshot_name,
          o.unread_by_admin as is_unread,
          o.main_image_id, o.created_at, o.updated_at,
          s.name as salesperson_name, s.store as salesperson_store,
          c.name as customer_name,
          f.storage_key as main_image_key, f.blurhash as main_image_blurhash,
          ${ORDER_STATUS_PRIORITY_CASE} as status_priority
      FROM orders o
      ${ORDER_SUMMARY_PROJECTION_JOIN}
      LEFT JOIN salespersons s ON o.salesperson_id = s.id
      LEFT JOIN customers c ON o.customer_id = c.id
      LEFT JOIN files f ON o.main_image_id = f.id AND (f.is_deleted IS NULL OR f.is_deleted = 0)
      WHERE ${whereClause}
      ORDER BY
          o.unread_by_admin DESC,
          status_priority ASC,
          o.created_at DESC
      LIMIT ? OFFSET ?
      `;

  const { results } = await query(db, listSql, [...bindParams, safeLimit, offset], {
    label: 'order.listForAdmin.list',
  });

  return {
    items: results.map((order) => ({
      ...mapOrderListItem(order),
      customerId: order.customer_id || null,
      customerName: order.customer_name || null,
      salespersonName: order.salesperson_name,
      storeId: order.store_id || null,
      store: order.store_name_snapshot || order.salesperson_store || null,
    })),
    total: countResult.total,
    page: safePage,
    limit: safeLimit,
    totalPages: Math.ceil(countResult.total / safeLimit),
  };
}

/**
 * 获取订单关联的文件列表
 * @param {D1Database} db
 * @param {string} orderId
 * @returns {Promise<Array>}
 */
export async function getFiles(db, orderId) {
  const result = await query(
    db,
    `
      SELECT f.id, f.name, f.original_name, f.mime_type, f.size, f.storage_key, f.blurhash, f.created_at
      FROM order_files of
      JOIN files f ON of.file_id = f.id
      WHERE of.order_id = ?
        AND (f.is_deleted IS NULL OR f.is_deleted = 0)
      ORDER BY of.sort_order ASC, f.created_at ASC
      `,
    [orderId],
    { label: 'order.files.list' }
  );

  return result.results.map((f) => ({
    id: f.id,
    filename: f.original_name || f.name,
    mimeType: f.mime_type,
    size: f.size,
    url: `/file/${f.storage_key}`,
    blurhash: f.blurhash,
    createdAt: f.created_at,
  }));
}
