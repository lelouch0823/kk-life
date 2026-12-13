import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  CreateOrderSchema,
  AddCommentSchema,
  UpdateSalesOrderSchema,
} from '../../schemas/sales.js';
import { MSG, generateId, generateOrderNo } from '../../../../_shared/utils.js';
import { normalizeOrderStatusFilter } from '../../../../api/utils/constants.js';
import { OrderRepository } from '../../../../repositories/OrderRepository.js';
import { parsePagination, requireEntity } from '../../_shared/route-helpers.js';
import { BadRequestError, NotFoundError, ForbiddenError } from '../../errors.js';
import { withCache } from '../../middleware/cache.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { scheduleOutboxProcessing } from '../_shared/outbox-helpers.js';
import { publishSingleDomainEventAndPoll } from '../../_shared/domain-outbox.js';
import {
  listOrderReturnHistory,
  listOrderShipmentHistory,
} from '../../../../repositories/order/history-queries.js';
import { processOrderUpdate } from '../../../../api/utils/order-utils.js';
import { OrderTimelineRepository } from '../../../../repositories/OrderTimelineRepository.js';
import { OrderCreationService } from '../../../../services/OrderCreationService.js';
import { maybeReleaseLineReservations } from '../../../../services/order-terminal-cleanup.js';
import { runIdempotentCommand, buildRequestFingerprint } from '../_shared/command-idempotency.js';
import {
  buildOrderDemandSyncTransitionsByLines,
  syncOrderDemandTransitionsByLines,
} from '../../../../api/utils/order-demand-sync.js';
import { chunkArray } from '../../../../lib/db/batch.js';
import { parseJsonObject } from '../../../../api/utils/json.js';
import { loadVariantReplenishmentMap } from '../_shared/variant-replenishment.js';

const SAFE_IN_CHUNK_SIZE = 80;

function parseOptionalNonNegativeInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : null;
}

function buildSpecSummaryFromObject(specs = {}, fallbackOptions = null, dimensionNameMap = null) {
  const parts = [];
  for (const key of ['color', 'size', 'material']) {
    const val = String(specs?.[key] || '').trim();
    if (val) parts.push(val);
  }
  if (parts.length > 0) return parts.join(' / ');
  if (fallbackOptions && typeof fallbackOptions === 'object') {
    const optParts = Object.entries(fallbackOptions)
      .map(([rawKey, rawVal]) => {
        const val = String(rawVal || '').trim();
        if (!val) return '';
        const dimName = dimensionNameMap?.get(rawKey);
        return dimName ? `${dimName}:${val}` : val;
      })
      .filter(Boolean);
    if (optParts.length > 0) return optParts.join(' / ');
  }
  return '';
}

/**
 * 为销售端订单列表附加多商品摘要与实时现货快照（严格销售白名单，禁止暴露成本字段）
 */
async function enrichSalesOrderListItems(db, items = []) {
  if (!db || !Array.isArray(items) || items.length === 0) return items;
  const orderIds = [...new Set(items.map((item) => item?.id).filter(Boolean))];
  if (orderIds.length === 0) return items;

  try {
    const linesByOrder = new Map();
    const variantIds = new Set();

    for (const chunk of chunkArray(orderIds, SAFE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await db
        .prepare(
          `SELECT id, order_id, product_id, variant_id, snapshot_name, snapshot_sku, snapshot_specs, ordered_qty
           FROM order_lines
           WHERE order_id IN (${placeholders})
           ORDER BY created_at ASC`
        )
        .bind(...chunk)
        .all();

      for (const row of results || []) {
        if (!row?.order_id) continue;
        if (!linesByOrder.has(row.order_id)) linesByOrder.set(row.order_id, []);
        linesByOrder.get(row.order_id).push(row);
        if (row.variant_id) variantIds.add(row.variant_id);
      }
    }

    if (linesByOrder.size === 0) return items;

    const variantIdList = [...variantIds];
    const variantStockMap = new Map();
    for (const chunk of chunkArray(variantIdList, SAFE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await db
        .prepare(
          `SELECT pv.id,
                  COALESCE(ib.available, COALESCE(ib.on_hand, pv.stock_quantity, 0)) AS available_quantity
           FROM product_variants pv
           LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
           WHERE pv.id IN (${placeholders})`
        )
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        if (!row?.id) continue;
        variantStockMap.set(row.id, Math.max(0, Math.trunc(Number(row.available_quantity || 0))));
      }
    }

    const replenishmentMap = await loadVariantReplenishmentMap(db, variantIdList);

    return items.map((item) => {
      const orderLines = linesByOrder.get(item.id) || [];
      if (orderLines.length === 0) {
        return {
          ...item,
          lineCount: 1,
          totalQuantity: Number(item.quantity || 1),
          linePreviews: [],
        };
      }

      const totalQuantity = orderLines.reduce(
        (sum, row) => sum + Math.max(0, Number(row.ordered_qty || 0)),
        0
      );
      const linePreviews = orderLines.slice(0, 3).map((row) => {
        const specs = parseJsonObject(row.snapshot_specs, {});
        const stockSnapshot = parseOptionalNonNegativeInt(specs?.stockSnapshot);
        const currentAvailableStock =
          row.variant_id && variantStockMap.has(row.variant_id)
            ? variantStockMap.get(row.variant_id)
            : null;
        const replenishmentQuantity = row.variant_id
          ? Number(replenishmentMap.get(row.variant_id)?.replenishment_quantity || 0)
          : 0;
        return {
          id: row.id,
          name: row.snapshot_name || '',
          sku: row.snapshot_sku || '',
          spec: buildSpecSummaryFromObject(specs),
          quantity: Math.max(0, Number(row.ordered_qty || 0)),
          productId: row.product_id || null,
          variantId: row.variant_id || null,
          stockSnapshot,
          currentAvailableStock,
          replenishmentQuantity,
        };
      });

      const primaryPreview = linePreviews[0] || null;
      return {
        ...item,
        lineCount: orderLines.length,
        totalQuantity: totalQuantity || Number(item.quantity || 1),
        linePreviews,
        primaryStockSnapshot: primaryPreview?.stockSnapshot ?? null,
        primaryCurrentStock: primaryPreview?.currentAvailableStock ?? null,
      };
    });
  } catch (error) {
    console.error('[sales/orders] enrichSalesOrderListItems failed:', error);
    return items;
  }
}

/**
 * 为销售端订单详情附加每行的 SKU、规格快照、下单时现货快照、实时现货与在途补货（严格销售白名单）
 */
async function enrichSalesOrderDetail(db, order) {
  if (!db || !order || !Array.isArray(order.lines) || order.lines.length === 0) return order;

  try {
    const dbLineMap = new Map();
    const { results: rawDbLines } = await db
      .prepare(
        `SELECT id, snapshot_sku, snapshot_specs, snapshot_image
         FROM order_lines
         WHERE order_id = ?`
      )
      .bind(order.id)
      .all();
    for (const row of rawDbLines || []) {
      if (row?.id) dbLineMap.set(row.id, row);
    }

    const variantIds = [...new Set(order.lines.map((l) => l?.variantId).filter(Boolean))];
    const productIds = [...new Set(order.lines.map((l) => l?.productId).filter(Boolean))];
    const imageFileIds = new Set();

    const variantInfoMap = new Map();
    for (const chunk of chunkArray(variantIds, SAFE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await db
        .prepare(
          `SELECT pv.id, pv.sku, pv.status, pv.options_values,
                  COALESCE(ib.available, COALESCE(ib.on_hand, pv.stock_quantity, 0)) AS available_quantity
           FROM product_variants pv
           LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
           WHERE pv.id IN (${placeholders})`
        )
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        if (!row?.id) continue;
        variantInfoMap.set(row.id, {
          sku: row.sku || '',
          status: row.status || null,
          options: parseJsonObject(row.options_values, {}),
          availableQuantity: Math.max(0, Math.trunc(Number(row.available_quantity || 0))),
        });
      }
    }

    const dimensionNameMap = new Map();
    for (const chunk of chunkArray(productIds, SAFE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await db
        .prepare(`SELECT id, name FROM product_dimensions WHERE product_id IN (${placeholders})`)
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        if (row?.id) dimensionNameMap.set(row.id, String(row.name || '').trim());
      }
    }

    const replenishmentMap = await loadVariantReplenishmentMap(db, variantIds);

    for (const line of order.lines) {
      const dbLine = dbLineMap.get(line.id);
      const imgId = dbLine?.snapshot_image || line.snapshotImage || null;
      if (imgId && !String(imgId).startsWith('/') && !String(imgId).startsWith('http')) {
        imageFileIds.add(imgId);
      }
    }

    const fileStorageKeyMap = new Map();
    for (const chunk of chunkArray([...imageFileIds], SAFE_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await db
        .prepare(
          `SELECT id, storage_key FROM files
           WHERE id IN (${placeholders})
             AND (is_deleted IS NULL OR is_deleted = 0)`
        )
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        if (row?.id && row?.storage_key) fileStorageKeyMap.set(row.id, row.storage_key);
      }
    }

    const payloadLines = Array.isArray(order.currentData?.lines) ? order.currentData.lines : [];

    const enrichedLines = order.lines.map((line, index) => {
      const dbLine = dbLineMap.get(line.id);
      const payloadLine = payloadLines[index] || {};
      const parsedSpecs = parseJsonObject(dbLine?.snapshot_specs, {});
      const liveVariant = line.variantId ? variantInfoMap.get(line.variantId) || null : null;
      const mergedSpecs = {
        brand: parsedSpecs.brand || payloadLine.brand || '',
        series: parsedSpecs.series || payloadLine.series || '',
        category: parsedSpecs.category || payloadLine.category || '',
        color: parsedSpecs.color || payloadLine.color || '',
        size: parsedSpecs.size || payloadLine.size || '',
        material: parsedSpecs.material || payloadLine.material || '',
        remark: parsedSpecs.remark || payloadLine.remark || '',
        deadline: parsedSpecs.deadline || payloadLine.deadline || '',
      };

      const stockSnapshot =
        parseOptionalNonNegativeInt(parsedSpecs.stockSnapshot) ??
        parseOptionalNonNegativeInt(payloadLine.stockSnapshot);

      const rawImg = dbLine?.snapshot_image || line.snapshotImage || null;
      let snapshotImageUrl = null;
      if (rawImg) {
        if (String(rawImg).startsWith('/') || String(rawImg).startsWith('http')) {
          snapshotImageUrl = String(rawImg);
        } else if (fileStorageKeyMap.has(rawImg)) {
          snapshotImageUrl = `/file/${fileStorageKeyMap.get(rawImg)}`;
        }
      }

      const sku = dbLine?.snapshot_sku || payloadLine.sku || liveVariant?.sku || '';
      const specSummary = buildSpecSummaryFromObject(
        mergedSpecs,
        liveVariant?.options,
        dimensionNameMap
      );
      const replenishmentQuantity = line.variantId
        ? Number(replenishmentMap.get(line.variantId)?.replenishment_quantity || 0)
        : 0;

      return {
        ...line,
        sku,
        brand: mergedSpecs.brand,
        specs: mergedSpecs,
        specSummary,
        stockSnapshot,
        currentAvailableStock: liveVariant ? liveVariant.availableQuantity : null,
        replenishmentQuantity,
        variantStatus: liveVariant ? liveVariant.status : null,
        snapshotImageUrl,
      };
    });

    return {
      ...order,
      lines: enrichedLines,
    };
  } catch (error) {
    console.error('[sales/orders] enrichSalesOrderDetail failed:', error);
    return order;
  }
}

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'sales-orders',
    action: 'sales.order.create',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'PATCH',
    path: '/:id/read',
    domain: 'sales-orders',
    action: 'sales.order.read',
    severity: 'normal',
    targetType: 'order',
  },
  {
    method: 'PATCH',
    path: '/:id',
    domain: 'sales-orders',
    action: 'sales.order.update',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'sales-orders',
    action: 'sales.order.void',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:id/comment',
    domain: 'sales-orders',
    action: 'sales.order.comment.create',
    severity: 'normal',
    targetType: 'order',
  },
]);

// H16: 删除局部 onError，由全局 errorHandler 统一处理（含 traceId、Sentry、审计）

/**
 * GET / - 获取订单列表
 */
app.get('/', withCache(20), async (c) => {
  const salesperson = c.get('salesperson');
  const { env } = c;
  const { page, limit } = parsePagination(c);
  const status = c.req.query('status');
  const search = c.req.query('search') || '';

  const orderRepo = new OrderRepository(env.DB);
  const result = await orderRepo.listBySalesperson(salesperson.id, {
    status: normalizeOrderStatusFilter(status),
    search: search.trim(),
    page,
    limit,
  });

  const enrichedItems = await enrichSalesOrderListItems(env.DB, result.items);

  return c.json({
    success: true,
    data: enrichedItems,
    pagination: {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages: result.totalPages,
    },
  });
});

/**
 * POST / - 创建订单
 */
app.post('/', zValidator('json', CreateOrderSchema), async (c) => {
  const salesperson = c.get('salesperson');
  const data = c.req.valid('json');
  const { env } = c;
  const orderRepo = new OrderRepository(env.DB);
  const service = new OrderCreationService(env.DB);

  // 建单为资金/库存上游命令：幂等键保护，网络重发不会产生重复订单（审查 C-H4）。
  // requireIdempotencyKey：缺键时按 ALLOW_MISSING_IDEMPOTENCY_KEY 开关语义拒绝/放行
  // （与 payments 一致）；三步执行（建单 → 需求同步 → 归档）非原子，重跑会产生重复订单
  let createdVariantId = null;
  let createdLineCount = 1;
  let createdTotalQuantity = 1;
  return runIdempotentCommand(c, {
    commandType: 'sales_order_create',
    scopeKey: `sales_order_create:${salesperson.id}`,
    requestFingerprint: buildRequestFingerprint({ salespersonId: salesperson.id, data }),
    mismatchMessage: '同一个幂等键不能提交不同的销售订单请求',
    inFlightMessage: '当前幂等键对应的销售订单请求仍在处理中',
    successStatus: 201,
    requireIdempotencyKey: true,
    execute: async () => {
      const orderId = generateId();
      const orderNo = generateOrderNo();

      // 业务逻辑：规范化 + 批量/单行绑定验证（允许无货在售规格） + 快照构建
      const { normalizedLines, bindingSnapshot, totalQuantity, effectiveVariantId } =
        await service.prepareCreateOrder(salesperson, data);
      createdVariantId = effectiveVariantId;
      createdLineCount = normalizedLines.length;
      createdTotalQuantity = totalQuantity;
      const primaryLine = normalizedLines[0] || null;

      // F6：批量/单行解析绑定商品主图，确保多商品预订袋每行与订单封面都有缩略图
      const resolvedLineImageIds =
        typeof service.resolveBoundMainImageFileIds === 'function'
          ? await service.resolveBoundMainImageFileIds(normalizedLines)
          : normalizedLines.length === 1 &&
              typeof service.resolveBoundMainImageFileId === 'function'
            ? [
                await service.resolveBoundMainImageFileId({
                  variantId: effectiveVariantId,
                  productId: primaryLine?.productId || data.productId || null,
                }),
              ]
            : normalizedLines.map(() => null);
      const linesWithImages = normalizedLines.map((line, index) => ({
        ...line,
        mainImageId: resolvedLineImageIds[index] || null,
      }));
      const resolvedHeaderImageId =
        data.fileIds[0] || resolvedLineImageIds.find(Boolean) || null;

      const isSingleLine = linesWithImages.length === 1;
      const headerData = {
        name: bindingSnapshot.name,
        size: bindingSnapshot.size,
        color: bindingSnapshot.color,
        material: bindingSnapshot.material,
        remark: data.remark,
        deadline: data.deadline,
        brand: bindingSnapshot.brand,
        category: bindingSnapshot.category,
        series: bindingSnapshot.series,
        sku: bindingSnapshot.sku,
        ...(isSingleLine &&
        primaryLine?.stockSnapshot !== null &&
        primaryLine?.stockSnapshot !== undefined
          ? { stockSnapshot: primaryLine.stockSnapshot }
          : {}),
      };

      // 校验销售员下单归属门店（包含未显式传 storeId 的默认路径，严格限于授权且启用门店）
      const allowedStoreIds =
        Array.isArray(salesperson.salesStoreIds) && salesperson.salesStoreIds.length > 0
          ? salesperson.salesStoreIds
          : salesperson.storeId
            ? [salesperson.storeId]
            : [];
      const isGlobalSalesWriter = Boolean(
        salesperson.isGlobalSales || c.get('dataScope')?.isGlobalWrite
      );
      const requestedStoreId = data.storeId ? String(data.storeId).trim() : '';
      const resolvedOrderStoreId = requestedStoreId || salesperson.storeId || allowedStoreIds[0] || null;
      if (resolvedOrderStoreId && !isGlobalSalesWriter && !allowedStoreIds.includes(resolvedOrderStoreId)) {
        throw new ForbiddenError('无权代表未授权门店创建订单');
      }

      if (resolvedOrderStoreId && env.DB && typeof env.DB.prepare === 'function') {
        try {
          const targetStore = await env.DB.prepare(
            'SELECT id, is_active FROM stores WHERE id = ? LIMIT 1'
          )
            .bind(resolvedOrderStoreId)
            .first();
          if (!targetStore || !targetStore.is_active) {
            throw new BadRequestError('指定的归属门店不存在或已停用');
          }
        } catch (err) {
          if (err instanceof BadRequestError) throw err;
          if (!/no such (table|column)/i.test(String(err?.message || ''))) {
            throw err;
          }
          // 兼容不含 stores 表的旧 mock 单元测试库
        }
      }

      // 1. 创建订单（事务）
      const createdOrder = await orderRepo.create({
        id: orderId,
        orderNo,
        salespersonId: salesperson.id,
        storeId: resolvedOrderStoreId,
        enforceSalesFileScope: true,
        data: headerData,
        quantity: totalQuantity,
        mainImageId: resolvedHeaderImageId,
        fileIds: data.fileIds,
        productId: isSingleLine ? primaryLine?.productId || data.productId || null : null,
        variantId: isSingleLine ? effectiveVariantId : null,
        lines: linesWithImages,
        timeline: {
          actionType: 'created',
          actorType: 'salesperson',
          actorId: salesperson.id,
          actorName: salesperson.name,
        },
      });
      const persistedOrderId = createdOrder?.id || orderId;
      const persistedOrderNo = createdOrder?.orderNo || orderNo;

      // 2. 需求同步（单行沿用既有路径，多行逐行聚合同步）
      if (isSingleLine) {
        await service.syncDemand(persistedOrderId, 'pending', totalQuantity, effectiveVariantId);
      } else {
        const transitions = buildOrderDemandSyncTransitionsByLines({
          orderId: persistedOrderId,
          previousStatus: null,
          nextStatus: 'pending',
          previousLines: [],
          nextLines: linesWithImages,
          previousFallback: {},
          nextFallback: { productId: null, variantId: null, quantity: totalQuantity },
        });
        for (const transition of transitions) {
          await service.demandService.syncOrderTransition(transition);
        }
      }

      // 3. 文件归档
      await service.archiveFiles(env, data.fileIds, persistedOrderNo);

      return { success: true, data: { id: persistedOrderId, orderNo: persistedOrderNo } };
    },
    onSuccess: async (responseBody) => {
      const { id: persistedOrderId, orderNo: persistedOrderNo } = responseBody.data;
      await service.publishEvents([
        {
          event_type: 'order_created_by_sales',
          aggregate_type: 'order',
          aggregate_id: persistedOrderId,
          payload: {
            order_id: persistedOrderId,
            order_no: persistedOrderNo,
            salesperson_id: salesperson.id,
            actor_name: salesperson.name,
          },
        },
      ]);
      scheduleOutboxProcessing(c, `sales-order-create:${persistedOrderId}`);
      scheduleAuditEvent(c, {
        domain: 'sales-orders',
        action: 'sales.order.create',
        result: 'success',
        severity: 'high',
        targetType: 'order',
        targetId: persistedOrderId,
        target_label: persistedOrderNo,
        summary: `${salesperson.name} created order ${persistedOrderNo}`,
        metadata: {
          salespersonId: salesperson.id,
          productId: data.productId || null,
          variantId: createdVariantId,
          lineCount: createdLineCount,
          totalQuantity: createdTotalQuantity,
        },
      });
    },
  });
});

/**
 * GET /:id - 获取订单详情
 */
app.get('/:id', async (c) => {
  const salesperson = c.get('salesperson');
  const orderId = c.req.param('id');
  const { env } = c;

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findByIdAndSalesperson(orderId, salesperson.id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );

  const tplRepo = new OrderTimelineRepository(env.DB);

  const [files, timeline, shipments, returns, enrichedOrder] = await Promise.all([
    orderRepo.getFiles(orderId),
    tplRepo.getTimeline(orderId),
    listOrderShipmentHistory(env.DB, orderId),
    listOrderReturnHistory(env.DB, orderId),
    enrichSalesOrderDetail(env.DB, order),
  ]);

  // Mark as read
  await orderRepo.markAsRead(orderId, 'sales');
  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'order_read_by_sales',
      aggregate_type: 'order',
      aggregate_id: orderId,
      payload: {
        order_id: orderId,
        salesperson_id: salesperson.id,
      },
    },
    `order-read-sales:${orderId}`
  );

  return c.json({
    success: true,
    data: {
      ...enrichedOrder,
      files,
      timeline,
      shipments,
      returns,
    },
  });
});

/**
 * PATCH /:id/read - 标记订单已读
 */
app.patch('/:id/read', async (c) => {
  const salesperson = c.get('salesperson');
  const orderId = c.req.param('id');
  const { env } = c;

  const orderRepo = new OrderRepository(env.DB);
  await requireEntity(
    orderRepo.findByIdAndSalesperson(orderId, salesperson.id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  await orderRepo.markAsRead(orderId, 'sales');
  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'order_read_by_sales',
      aggregate_type: 'order',
      aggregate_id: orderId,
      payload: {
        order_id: orderId,
        salesperson_id: salesperson.id,
      },
    },
    `order-read-sales:${orderId}`
  );
  scheduleAuditEvent(c, {
    domain: 'sales-orders',
    action: 'sales.order.read',
    result: 'success',
    severity: 'normal',
    targetType: 'order',
    targetId: orderId,
    target_label: orderId,
    summary: `${salesperson.name} marked order ${orderId} as read`,
  });

  return c.json({ success: true, message: MSG.ORDER.ALREADY_READ });
});

/**
 * PATCH /:id - 修改订单
 */
app.patch('/:id', zValidator('json', UpdateSalesOrderSchema), async (c) => {
  const salesperson = c.get('salesperson');
  const orderId = c.req.param('id');
  const body = c.req.valid('json');
  const { env } = c;

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findByIdAndSalesperson(orderId, salesperson.id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );

  const editableStatuses = ['pending', 'rejected', 'void'];
  if (!editableStatuses.includes(order.status)) {
    throw new ForbiddenError(MSG.ORDER.ONLY_PENDING_CAN_EDIT);
  }

  const service = new OrderCreationService(env.DB);

  // 业务逻辑：字段过滤 + 绑定验证 + 快照构建
  const { finalUpdates, normalizedVariantId, reason, fileIds, productId } =
    await service.prepareUpdateOrder(order, body);

  // R2（F2）：手工单单价快照——updates.unitPrice → 行列 unit_price
  //（绑定商品的单由 syncCompatibilityOrderLineSnapshot 400 拒绝）
  const unitPrice =
    finalUpdates && Object.prototype.hasOwnProperty.call(finalUpdates, 'unitPrice')
      ? finalUpdates.unitPrice
      : undefined;

  const updateResult = await processOrderUpdate({
    env,
    orderId,
    orderNo: order.orderNo,
    currentData: order.currentData,
    currentStatus: order.status,
    updates: finalUpdates,
    fileIds,
    productId,
    variantId: normalizedVariantId,
    unitPrice,
    currentProductId: order.productId,
    currentVariantId: order.variantId,
    allowedFields: service.getSalesEditableFields(),
    actor: { type: 'salesperson', id: salesperson.id, name: salesperson.name },
    salespersonId: salesperson.id,
    enforceSalesFileScope: true,
    reason,
    deferNotifications: true,
  });

  if (updateResult?.outboxEvents?.length) {
    await service.publishEvents(updateResult.outboxEvents);
    scheduleOutboxProcessing(c, `sales-order-update:${orderId}`);
  }

  // 需求同步
  const nextStatus = ['rejected', 'void'].includes(order.status)
    ? 'pending'
    : (finalUpdates?.status ?? order.status);
  const nextVariantId = normalizedVariantId !== undefined ? normalizedVariantId : order.variantId;
  const nextQuantity = finalUpdates?.quantity ?? order.quantity;
  await service.syncDemandTransitions({
    orderId,
    previousStatus: order.status,
    nextStatus,
    previousQuantity: order.quantity,
    nextQuantity,
    previousVariantId: order.variantId,
    nextVariantId,
  });

  // 终态清算：void/rejected 时释放行级预留（B-H1，与订单级释放互补）
  await maybeReleaseLineReservations(env.DB, orderId, order.status, nextStatus, {
    actorId: salesperson.id,
    actorName: salesperson.name,
  });

  if (['rejected', 'void'].includes(order.status)) {
    await orderRepo.updateStatus(orderId, 'pending', 'sales', {
      expectedCurrentStatus: order.status,
    });
  }

  scheduleAuditEvent(c, {
    domain: 'sales-orders',
    action: 'sales.order.update',
    result: 'success',
    severity: 'high',
    targetType: 'order',
    targetId: orderId,
    target_label: order.orderNo,
    summary: `${salesperson.name} updated order ${order.orderNo}`,
    metadata: {
      reason,
      productId: productId || null,
      variantId: normalizedVariantId ?? order.variantId,
    },
  });

  return c.json({ success: true, message: MSG.ORDER.UPDATE_SUCCESS });
});

/**
 * DELETE /:id - 作废订单
 */
app.delete('/:id', async (c) => {
  const salesperson = c.get('salesperson');
  const orderId = c.req.param('id');
  const { env } = c;

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findByIdAndSalesperson(orderId, salesperson.id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  if (order.status !== 'pending') throw new ForbiddenError(MSG.ORDER.ONLY_PENDING_CAN_VOID);

  // P1-6：强制下沉 expectedCurrentStatus = 'pending' 至 SQL WHERE status = ?，
  // 杜绝管理员并发确认后销售端越权作废已确认订单；并改用按行需求同步（兼容多行单）。
  await orderRepo.updateStatus(orderId, 'void', 'sales', {
    expectedCurrentStatus: 'pending',
  });

  const service = new OrderCreationService(env.DB);
  await syncOrderDemandTransitionsByLines(service.demandService, {
    orderId,
    previousStatus: order.status,
    nextStatus: 'void',
    previousLines: order.lines || [],
    nextLines: order.lines || [],
    previousFallback: {
      productId: order.productId,
      variantId: order.variantId,
      quantity: order.quantity,
    },
    nextFallback: {
      productId: order.productId,
      variantId: order.variantId,
      quantity: order.quantity,
    },
  });
  // 终态清算：释放行级预留（B-H1，与订单级预留释放互补）
  await maybeReleaseLineReservations(env.DB, orderId, order.status, 'void', {
    actorId: salesperson.id,
    actorName: salesperson.name,
  });

  // SOTA: 记录时间轴
  const tplRepo = new OrderTimelineRepository(env.DB);
  await tplRepo.addTimelineEntry(orderId, {
    actionType: 'status_changed',
    actorType: 'salesperson',
    actorId: salesperson.id,
    actorName: salesperson.name,
    oldValue: order.status,
    newValue: 'void',
    reason: 'Salesperson voided the order',
  });

  await service.publishEvents([
    {
      event_type: 'order_status_changed_by_sales',
      aggregate_type: 'order',
      aggregate_id: orderId,
      payload: {
        order_id: orderId,
        order_no: order.orderNo,
        salesperson_id: salesperson.id,
        actor_name: salesperson.name,
        status: 'void',
      },
    },
  ]);
  scheduleOutboxProcessing(c, `sales-order-status:${orderId}:void`);
  scheduleAuditEvent(c, {
    domain: 'sales-orders',
    action: 'sales.order.void',
    result: 'success',
    severity: 'high',
    targetType: 'order',
    targetId: orderId,
    target_label: order.orderNo,
    summary: `${salesperson.name} voided order ${order.orderNo}`,
    changes_json: { before: { status: order.status }, after: { status: 'void' } },
  });

  return c.json({ success: true, message: MSG.ORDER.VOID_SUCCESS });
});

/**
 * POST /:id/comment - 添加留言
 */
app.post('/:id/comment', zValidator('json', AddCommentSchema), async (c) => {
  const salesperson = c.get('salesperson');
  const orderId = c.req.param('id');
  const { comment } = c.req.valid('json');
  const { env } = c;

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findByIdAndSalesperson(orderId, salesperson.id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );

  const tplRepo = new OrderTimelineRepository(env.DB);

  await tplRepo.addTimelineEntry(orderId, {
    actionType: 'comment',
    actorType: 'salesperson',
    actorId: salesperson.id,
    actorName: salesperson.name,
    comment: comment.trim(),
  });

  await orderRepo.setUnread(orderId, 'sales');

  const service = new OrderCreationService(env.DB);
  await service.publishEvents([
    {
      event_type: 'order_comment_created_by_sales',
      aggregate_type: 'order',
      aggregate_id: orderId,
      payload: {
        order_id: orderId,
        order_no: order.orderNo,
        salesperson_id: salesperson.id,
        actor_name: salesperson.name,
        comment: comment.trim(),
      },
    },
  ]);
  scheduleOutboxProcessing(c, `sales-order-comment:${orderId}`);
  scheduleAuditEvent(c, {
    domain: 'sales-orders',
    action: 'sales.order.comment.create',
    result: 'success',
    severity: 'normal',
    targetType: 'order',
    targetId: orderId,
    target_label: order.orderNo,
    summary: `${salesperson.name} commented on order ${order.orderNo}`,
    metadata: { comment: comment.trim() },
  });
  return c.json({ success: true, message: MSG.ORDER.COMMENT_ADDED });
});

export default app;
