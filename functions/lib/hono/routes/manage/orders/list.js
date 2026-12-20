import { Hono } from 'hono';
import { OrderRepository } from '../../../../../repositories/OrderRepository.js';
import { OrderStatsRepository } from '../../../../../repositories/OrderStatsRepository.js';
import { mapOrderListItem } from '../../../../../repositories/order/helpers.js';
import { parseJsonObject } from '../../../../../api/utils/json.js';
import {
  expandOrderStatusFilter,
  MSG,
  ORDER_DELIVERY_STATUSES,
  ORDER_FILTER_STATUSES,
  normalizeOrderDeliveryStatusFilter,
  normalizeOrderStatusFilter,
  ORDER_PROCUREMENT_STATUSES,
  normalizeOrderProcurementStatus,
  getChinaDayStart,
  getChinaDateStr,
  DateUtils,
} from '../../../../../_shared/utils.js';
import { parsePagination } from '../../../_shared/route-helpers.js';
import { escapeCSV } from '../../../../../api/utils/csv.js';
import { withCache } from '../../../middleware/cache.js';
import { noStoreMiddleware, NO_STORE_CACHE_CONTROL } from '../../../middleware/no-store.js';
import { chunkArray } from '../../../../../lib/db/batch.js';
import { BadRequestError } from '../../../errors.js';
import { resolveRequestStoreFilter } from './authz-helpers.js';
import {
  ORDER_SUMMARY_PROJECTION_JOIN,
  appendOrderSummaryDeliveryStatusFilter,
  appendOrderSummaryProductSearchFilter,
  appendOrderSummaryProgressStatusFilter,
} from '../../../../../repositories/order/summary-projection.js';

/** 导出订单的最大行数 */
const MAX_EXPORT_LIMIT = 10_000;
/** 单次按勾选 ID 列表导出的最大条数 */
const MAX_EXPORT_IDS = 1_000;

const app = new Hono();

/**
 * GET / - 获取订单列表
 */
app.get('/', async (c) => {
  const { env } = c;
  const { page, limit } = parsePagination(c);
  const salespersonId = c.req.query('salesperson');
  const requestedStoreId = c.req.query('storeId');
  const status = c.req.query('status');
  const procurementStatus = c.req.query('procurementStatus');
  const deliveryStatus = c.req.query('deliveryStatus');
  const search = c.req.query('search');
  const startTime = parseInt(c.req.query('startTime') || '0', 10);
  const endTime = parseInt(c.req.query('endTime') || '0', 10);
  const includeArchived = c.req.query('includeArchived') === 'true';
  const archivedOnly = c.req.query('archivedOnly') === 'true';

  const effectiveStoreIds = resolveRequestStoreFilter(c, requestedStoreId);

  const salespersonsQuery =
    Array.isArray(effectiveStoreIds) && effectiveStoreIds.length > 0
      ? env.DB.prepare(
          'SELECT id, name, store FROM salespersons WHERE is_active = 1 AND store_id IN (SELECT value FROM json_each(?)) ORDER BY name'
        ).bind(JSON.stringify(effectiveStoreIds))
      : env.DB.prepare(
          'SELECT id, name, store FROM salespersons WHERE is_active = 1 ORDER BY name'
        );

  const orderRepo = new OrderRepository(env.DB);
  const [result, { results: salespersons }] = await Promise.all([
    orderRepo.listForAdmin({
      salespersonId,
      storeIds: effectiveStoreIds,
      status: normalizeOrderStatusFilter(status),
      procurementStatus: normalizeOrderProcurementStatus(procurementStatus),
      deliveryStatus: normalizeOrderDeliveryStatusFilter(deliveryStatus),
      search,
      startTime,
      endTime,
      includeArchived,
      archivedOnly,
      page,
      limit,
    }),
    Array.isArray(effectiveStoreIds) && effectiveStoreIds.length === 0
      ? Promise.resolve({ results: [] })
      : salespersonsQuery.all(),
  ]);

  return c.json({
    success: true,
    data: result.items,
    pagination: {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages: result.totalPages,
    },
    salespersons: salespersons.map((s) => ({
      id: s.id,
      name: s.name,
      store: s.store,
    })),
    statuses: ORDER_FILTER_STATUSES,
    procurementStatuses: ORDER_PROCUREMENT_STATUSES,
    deliveryStatuses: ORDER_DELIVERY_STATUSES,
  });
});

/**
 * GET /stats - 获取订单统计数据
 */
app.get('/stats', withCache(20), async (c) => {
  const { env } = c;
  const effectiveStoreIds = resolveRequestStoreFilter(c, c.req.query('storeId'));
  const statsRepo = new OrderStatsRepository(env.DB);
  const todayStart = getChinaDayStart();
  const weekStart = todayStart - 6 * 24 * 60 * 60 * 1000;
  const monthStart = todayStart - 29 * 24 * 60 * 60 * 1000;

  const stats = await statsRepo.getAdminStats(todayStart, weekStart, monthStart, {
    storeIds: effectiveStoreIds,
  });

  const trendMap = new Map();
  stats.recentTrend.forEach((row) => trendMap.set(row.date, row.count));

  const monthTrend = [];
  for (let i = 29; i >= 0; i--) {
    const dateStr = getChinaDateStr(todayStart - i * 24 * 60 * 60 * 1000);
    monthTrend.push({
      date: dateStr,
      count: trendMap.get(dateStr) || 0,
    });
  }

  return c.json({
    success: true,
    data: {
      todayCount: stats.today,
      pendingCount: stats.statusDistribution['pending'] || 0,
      weekCount: stats.week,
      awaitingDeliveryCount: stats.awaitingDelivery || 0,
      deliveredCount: stats.delivered || 0,
      partiallyReturnedCount: stats.partiallyReturned || 0,
      returnedCount: stats.returned || 0,
      statusDistribution: stats.statusDistribution,
      deliveryStatusDistribution: stats.deliveryStatusDistribution || {},
      monthTrend,
    },
  });
});

/**
 * GET /export - 导出订单为 CSV
 */
app.get('/export', noStoreMiddleware(), async (c) => {
  const { env } = c;
  const url = new URL(c.req.url);
  const salespersonId = url.searchParams.get('salesperson');
  const requestedStoreId = url.searchParams.get('storeId');
  const effectiveStoreIds = resolveRequestStoreFilter(c, requestedStoreId);
  const status = url.searchParams.get('status');
  const procurementStatus = url.searchParams.get('procurementStatus');
  const deliveryStatus = url.searchParams.get('deliveryStatus');
  const search = url.searchParams.get('search');
  const fromDate = url.searchParams.get('from');
  const toDate = url.searchParams.get('to');

  // 支持按 ID 列表筛选（批量导出选中订单）
  const ids = [...new Set(url.searchParams.getAll('ids').filter(Boolean))];
  if (ids.length > MAX_EXPORT_IDS) {
    throw new BadRequestError(`单次按勾选导出最多支持 ${MAX_EXPORT_IDS} 条订单`);
  }
  const SAFE_IN_CHUNK_SIZE = 90;

  let orders = [];
  const selectSqlPrefix = `
    SELECT
      o.*,
      order_summary.display_status as display_status,
      order_summary.ordered_qty as line_ordered_qty,
      order_summary.shipped_qty as line_shipped_qty,
      order_summary.returned_qty as line_returned_qty,
      order_summary.cancelled_qty as line_cancelled_qty,
      order_summary.snapshot_name as snapshot_name,
      s.name as salesperson_name,
      s.store as salesperson_store
    FROM orders o
    ${ORDER_SUMMARY_PROJECTION_JOIN}
    LEFT JOIN salespersons s ON o.salesperson_id = s.id
  `;

  if (ids.length > 0) {
    // 逐块独立查询，严守 D1 单语句 100 绑定参数上限（<= 90）
    const allowedStoreSet = Array.isArray(effectiveStoreIds) ? new Set(effectiveStoreIds) : null;
    for (const idChunk of chunkArray(ids, SAFE_IN_CHUNK_SIZE)) {
      const placeholders = idChunk.map(() => '?').join(', ');
      const { results = [] } = await env.DB.prepare(
        `${selectSqlPrefix}
         WHERE o.archived_at IS NULL AND o.id IN (${placeholders})
         ORDER BY o.created_at DESC`
      )
        .bind(...idChunk)
        .all();
      orders.push(
        ...(allowedStoreSet ? results.filter((r) => allowedStoreSet.has(r.store_id)) : results)
      );
    }
    orders = orders
      .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0))
      .slice(0, MAX_EXPORT_LIMIT);
  } else {
    let whereClause = 'o.archived_at IS NULL';
    const bindParams = [];

    if (Array.isArray(effectiveStoreIds)) {
      if (effectiveStoreIds.length === 0) {
        whereClause += ' AND 1=0';
      } else {
        const scoped = [...new Set(effectiveStoreIds.filter(Boolean))];
        if (scoped.length === 0) {
          whereClause += ' AND 1=0';
        } else {
          whereClause += ' AND o.store_id IN (SELECT value FROM json_each(?))';
          bindParams.push(JSON.stringify(scoped));
        }
      }
    }

    if (salespersonId) {
      whereClause += ' AND o.salesperson_id = ?';
      bindParams.push(salespersonId);
    }

    const statusValues = expandOrderStatusFilter(status);
    if (statusValues.length === 1) {
      whereClause += ' AND o.status = ?';
      bindParams.push(statusValues[0]);
    } else if (statusValues.length > 1) {
      whereClause += ` AND o.status IN (${statusValues.map(() => '?').join(', ')})`;
      bindParams.push(...statusValues);
    }
    whereClause = appendOrderSummaryProgressStatusFilter(
      whereClause,
      bindParams,
      normalizeOrderProcurementStatus(procurementStatus)
    );
    whereClause = appendOrderSummaryDeliveryStatusFilter(
      whereClause,
      bindParams,
      normalizeOrderDeliveryStatusFilter(deliveryStatus)
    );
    whereClause = appendOrderSummaryProductSearchFilter(whereClause, bindParams, search);

    if (fromDate) {
      const parsedFrom = DateUtils.parseChinaDate(fromDate);
      if (!Number.isFinite(parsedFrom)) {
        throw new BadRequestError('无效的起始日期参数');
      }
      whereClause += ' AND o.created_at >= ?';
      bindParams.push(parsedFrom);
    }
    if (toDate) {
      const parsedTo = DateUtils.parseChinaDate(toDate);
      if (!Number.isFinite(parsedTo)) {
        throw new BadRequestError('无效的截止日期参数');
      }
      whereClause += ' AND o.created_at < ?';
      bindParams.push(parsedTo + 86400000);
    }

    const { results = [] } = await env.DB.prepare(
      `${selectSqlPrefix}
       WHERE ${whereClause}
       ORDER BY o.created_at DESC
       LIMIT ${MAX_EXPORT_LIMIT}`
    )
      .bind(...bindParams)
      .all();
    orders = results;
  }

  // CSV generation logic (concise)
  const columns = [
    { key: 'order_no', label: MSG.EXPORT.HEADERS.ORDER_NO },
    { key: 'product_name', label: MSG.EXPORT.HEADERS.PRODUCT_NAME },
    { key: 'status', label: MSG.EXPORT.HEADERS.STATUS },
    { key: 'fulfillment_status', label: MSG.EXPORT.HEADERS.FULFILLMENT_STATUS },
    { key: 'delivery_status', label: MSG.EXPORT.HEADERS.DELIVERY_STATUS },
    { key: 'returned_quantity', label: MSG.EXPORT.HEADERS.RETURNED_QUANTITY },
    { key: 'salesperson', label: MSG.EXPORT.HEADERS.SALESPERSON },
    { key: 'created_at', label: MSG.EXPORT.HEADERS.CREATED_AT },
  ];

  const header = columns.map((c) => c.label).join(',');
  const rows = orders.map((o) => {
    const data = parseJsonObject(o.current_data, {});
    const mapped = mapOrderListItem(o);
    return [
      escapeCSV(o.order_no),
      escapeCSV(data.name || o.snapshot_name || ''),
      escapeCSV(MSG.ORDER.STATUS?.[mapped.status] || MSG.ORDER.STATUS?.[o.status] || o.status),
      escapeCSV(
        MSG.ORDER.FULFILLMENT_STATUS?.[mapped.fulfillmentStatus] || mapped.fulfillmentStatus
      ),
      escapeCSV(MSG.ORDER.DELIVERY_STATUS?.[mapped.deliveryStatus] || mapped.deliveryStatus),
      escapeCSV(Number(o.line_returned_qty || 0)),
      escapeCSV(o.salesperson_name),
      escapeCSV(getChinaDateStr(o.created_at)),
    ].join(',');
  });

  const csv = '\uFEFF' + [header, ...rows].join('\n');
  const filename = `orders_${getChinaDateStr()}.csv`;

  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': NO_STORE_CACHE_CONTROL,
    },
  });
});

export default app;
