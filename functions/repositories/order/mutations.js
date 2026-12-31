/**
 * 订单变更操作 (Order Mutations)
 * ==============================
 *
 * 封装所有订单相关的 INSERT/UPDATE/DELETE 语句构建与原子批次执行。
 * 暴露 `prepare*Statements` 供 `OrderStateTransitionService` 与 `OrderCommandService`
 * 组合为单一原子 D1 Batch（覆盖订单表 + 订单行 + 需求预留 + 终态清算 + 时间轴 + Outbox + 幂等终结）。
 *
 * @module repositories/order/mutations
 */

import { generateId, now } from '../../api/utils/id.js';
import {
  assertOrderStatusTransition,
  normalizeOrderStatus,
} from '../../../shared/utils/order-state-machine.js';
import { chunkArray, executeAtomicBatch } from '../../lib/db/batch.js';
import { D1_MAX_BATCH_SIZE } from '../../api/utils/constants.js';
import { BadRequestError, ConflictError } from '../../lib/hono/errors.js';
import {
  getPrefetchedOrderLineState,
  prefetchOrderLineSnapshots,
  prefetchOrderLineStates,
} from './line-prefetch.js';
import { createOrderPayloadUpsertStatement, deriveOrderSummaryFields } from './payloads.js';
import {
  INSUFFICIENT_VARIANT_STOCK_ERROR,
  ORDER_SHIPPED_VOID_GUARD_ERROR,
  ORDER_DELIVERED_COMPLETENESS_ERROR,
  ARCHIVED_ORDER_MUTATION_MESSAGE,
  ORDER_LINE_PROGRESS_REWRITE_CONFLICT_MESSAGE,
  ORDER_AMOUNT_BELOW_PAID_CONFLICT_MESSAGE,
  assertOrderIsActiveForMutation,
  buildPreviousWriteAssertionStatement,
  buildNoFulfillmentProgressAssertionStatement,
  buildOrderAmountCoversPaidAssertionStatement,
  hasOrderLineFulfillmentProgress,
  isPreviousWriteAssertionError,
  normalizeGuardedOrderUpdateError,
  getUnreadOtherField,
  extractDeadlineDate,
  normalizeQuantity,
  normalizeCreateLine,
  buildCreateLines,
  buildHeaderDataFromLines,
  syncImplicitSingleLineData,
  assertSalesScopedFileIds,
  assertOrderStatusCompatibleWithLines,
  syncCompatibilityOrderLineSnapshot,
  buildCompatibilityLineProgressStatements,
  buildOrderLineInsertStatement,
} from './mutation-helpers.js';

const FULFILLED_COMPLETENESS_GUARD_SQL =
  ' AND NOT EXISTS (SELECT 1 FROM order_lines ol WHERE ol.order_id = orders.id AND COALESCE(ol.shipped_qty, 0) < MAX(COALESCE(ol.ordered_qty, 0) - COALESCE(ol.cancelled_qty, 0), 0))';
const CANCEL_SHIPPED_GUARD_SQL =
  ' AND NOT EXISTS (SELECT 1 FROM order_lines ol WHERE ol.order_id = orders.id AND COALESCE(ol.shipped_qty, 0) > 0)';

// 只绑定一份紧凑快照，不随明细数增加 SQL 或占位符。行主键唯一，等行数且差集为空
// 即逐行相等；EXCEPT 也能正确比较未绑定的 NULL，不依赖 updated_at 或行顺序。
const DEMAND_COLUMNS = [
  'id', 'product_id', 'variant_id', 'ordered_qty', 'shipped_qty', 'cancelled_qty',
  'reserved_qty', 'procured_qty', 'received_qty',
];
const DEMAND_SNAPSHOT_GUARD_SQL = `
  AND (SELECT COUNT(*) FROM order_lines WHERE order_id = orders.id) = ?
  AND NOT EXISTS (
    SELECT ${DEMAND_COLUMNS.join(', ')} FROM order_lines WHERE order_id = orders.id
    EXCEPT
    SELECT ${DEMAND_COLUMNS.map((_, i) => `json_extract(value, '$[${i}]')`).join(', ')}
    FROM json_each(?)
  )`;

function buildOrderDemandGuard(lines, order) {
  if (!lines.length) {
    // 历史无行订单由头表推导需求，兼容 DTO 中的虚拟行不能作为真实行参与 CAS。
    return {
      clause: ` AND variant_id IS ? AND quantity IS ?
                AND NOT EXISTS (SELECT 1 FROM order_lines WHERE order_id = orders.id)`,
      params: [order?.variant_id ?? null, order?.quantity ?? null],
    };
  }
  const snapshot = lines.map((line) => DEMAND_COLUMNS.map((column) => line[column]));
  return { clause: DEMAND_SNAPSHOT_GUARD_SQL, params: [lines.length, JSON.stringify(snapshot)] };
}

/**
 * P1-2：历史 'delivered' 别名与规范态 'fulfilled' 互为规范等价集，
 * 过渡期乐观锁按等价集匹配 `status IN ('fulfilled', 'delivered')`，
 * 杜绝将归一化后的 'fulfilled' 绑定到 `WHERE status = ?` 对历史 'delivered' 行永久 409 死锁。
 */
function buildOrderStatusEquivalenceGuard(expectedStatus) {
  const normalized = normalizeOrderStatus(expectedStatus) || expectedStatus;
  if (normalized === 'fulfilled') {
    return {
      clause: " AND status IN ('fulfilled', 'delivered')",
      params: [],
    };
  }
  return {
    clause: ' AND status = ?',
    params: [normalized],
  };
}

export { archive, restore, deleteWithRelations, markAsRead, setUnread } from './mutations-lifecycle.js';
export { INSUFFICIENT_VARIANT_STOCK_ERROR, ORDER_SHIPPED_VOID_GUARD_ERROR, ORDER_DELIVERED_COMPLETENESS_ERROR };

/**
 * B17：组合写入必须落在单个 D1 batch 内才算原子。超限直接拒绝（400），绝不静默拆块。
 */
export function assertSingleBatchAtomicity(statementCount, operationLabel) {
  if (statementCount > D1_MAX_BATCH_SIZE) {
    throw new BadRequestError(
      `${operationLabel}内容过大（${statementCount} 条写入语句超出单事务上限 ${D1_MAX_BATCH_SIZE}），` +
        '请减少订单明细或附件数量后提交'
    );
  }
}

/**
 * 构建创建订单的原子写入语句组（支持上层拼接 DemandService / Outbox / 幂等终结语句同批提交）。
 */
export async function prepareCreateStatements(
  db,
  timelineRepo,
  {
    id,
    orderNo,
    salespersonId,
    customerId = null,
    storeId = null,
    storeNameSnapshot = null,
    data,
    status = 'pending',
    mainImageId = null,
    quantity = 1,
    fileIds = [],
    timeline,
    productId = null,
    variantId = null,
    lines = [],
    enforceSalesFileScope = false,
    timestamp: explicitTimestamp = undefined,
  }
) {
  const timestamp = explicitTimestamp ?? now();
  if (enforceSalesFileScope) {
    await assertSalesScopedFileIds(db, fileIds, salespersonId);
  }
  const normalizedStoreId = storeId ? String(storeId).trim() : null;
  const normalizedStoreName = storeNameSnapshot ? String(storeNameSnapshot).trim() : null;
  const rawNormalizedLines = buildCreateLines({
    lines,
    data,
    quantity,
    productId,
    variantId,
    mainImageId,
  });
  const normalizedLines = rawNormalizedLines.map((line) => ({
    ...line,
    id: line.id || generateId(),
  }));
  const primaryLine =
    normalizedLines[0] ||
    normalizeCreateLine({}, { data, quantity, productId, variantId, mainImageId });
  const normalizedQuantity = normalizedLines.reduce(
    (sum, line) => sum + normalizeQuantity(line.quantity),
    0
  );
  const normalizedStatus = normalizeOrderStatus(status || 'pending') || 'pending';
  const headerData = buildHeaderDataFromLines({}, normalizedLines);
  const orderData = JSON.stringify(headerData);
  const deadlineDate = extractDeadlineDate(primaryLine.data);
  const { summaryName, summaryBrand, summarySku } = deriveOrderSummaryFields(primaryLine.data);
  const batchStatements = [];

  batchStatements.push(
    db
      .prepare(
        `
        INSERT INTO orders (
          id, order_no, salesperson_id, customer_id, original_data, current_data, status,
          main_image_id, quantity, summary_name, summary_brand, summary_sku,
          unread_by_admin, unread_by_sales, deadline_date, created_at, updated_at,
          product_id, variant_id, store_id, store_name_snapshot
        )
        VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?,
          COALESCE(
            ?,
            (SELECT COALESCE(sp.store_id, u.primary_store_id)
             FROM salespersons sp
             LEFT JOIN users u ON u.id = COALESCE(sp.user_id, sp.id)
             WHERE sp.id = ?
             LIMIT 1)
          ),
          COALESCE(
            ?,
            (SELECT st_explicit.name FROM stores st_explicit WHERE st_explicit.id = ? LIMIT 1),
            (SELECT COALESCE(st.name, NULLIF(TRIM(sp.store), ''), NULLIF(TRIM(u.store), ''))
             FROM salespersons sp
             LEFT JOIN users u ON u.id = COALESCE(sp.user_id, sp.id)
             LEFT JOIN stores st ON st.id = COALESCE(sp.store_id, u.primary_store_id)
             WHERE sp.id = ?
             LIMIT 1)
          )
        )
        `
      )
      .bind(
        id,
        orderNo,
        salespersonId,
        customerId,
        orderData,
        orderData,
        normalizedStatus,
        mainImageId,
        normalizedQuantity,
        summaryName,
        summaryBrand,
        summarySku,
        deadlineDate,
        timestamp,
        timestamp,
        normalizedLines.length === 1 ? primaryLine.productId : null,
        normalizedLines.length === 1 ? primaryLine.variantId : null,
        normalizedStoreId,
        salespersonId ?? null,
        normalizedStoreName,
        normalizedStoreId,
        salespersonId ?? null
      )
  );

  normalizedLines.forEach((line) => {
    batchStatements.push(
      buildOrderLineInsertStatement(db, {
        orderId: id,
        line,
        status: normalizedStatus,
        mainImageId,
        timestamp,
      })
    );
  });

  batchStatements.push(
    createOrderPayloadUpsertStatement(db, {
      orderId: id,
      originalData: orderData,
      currentData: orderData,
      createdAt: timestamp,
      updatedAt: timestamp,
    })
  );

  // 销售预订单（未上传附件）仅回填了绑定商品/变体主图：同步写入 order_files，
  // 避免订单列表有缩略图而详情图片区为空（历史数据由 0131 迁移回填）。
  const uniqueFileIds = [...new Set((Array.isArray(fileIds) ? fileIds : []).filter(Boolean))];
  const boundFallbackImageId =
    mainImageId || normalizedLines.find((line) => line.mainImageId)?.mainImageId || null;
  const resolvedOrderFileIds =
    uniqueFileIds.length > 0 ? uniqueFileIds : boundFallbackImageId ? [boundFallbackImageId] : [];
  resolvedOrderFileIds.forEach((fileId, index) => {
    batchStatements.push(
      db
        .prepare(
          `
          INSERT OR IGNORE INTO order_files (id, order_id, file_id, section, sort_order, added_at)
          VALUES (?, ?, ?, 'product', ?, ?)
          `
        )
        .bind(generateId(), id, fileId, index, timestamp)
    );
  });

  if (timeline && timelineRepo) {
    const stmt = timelineRepo.createInsertStatement(id, timeline);
    if (stmt) batchStatements.push(stmt);
  }

  return {
    id,
    orderNo,
    timestamp,
    normalizedStatus,
    normalizedQuantity,
    normalizedLines,
    primaryLine,
    statements: batchStatements,
  };
}

/**
 * 创建新订单（单 batch 原子提交）
 */
export async function create(db, timelineRepo, payload) {
  const prepared = await prepareCreateStatements(db, timelineRepo, payload);
  assertSingleBatchAtomicity(prepared.statements.length, '订单创建');
  await executeAtomicBatch(db, prepared.statements);
  return { id: prepared.id, orderNo: prepared.orderNo };
}

/**
 * 构建订单组合更新的原子语句组（供 updateComposite 与 OrderCommandService 复用）。
 */
export async function prepareUpdateCompositeStatements(
  db,
  {
    id,
    actorType,
    newData,
    explicitLineMutation = undefined,
    productId = undefined,
    variantId = undefined,
    unitPrice = undefined,
    salespersonId = undefined,
    scopeSalespersonId = undefined,
    status = undefined,
    expectedCurrentStatus = undefined,
    fileIds = undefined,
    forceStatusTransition = false,
    inventoryService: _inventoryService = undefined,
    enforceSalesFileScope = false,
    expectedUpdatedAt = undefined,
    timestamp: explicitTimestamp = undefined,
  }
) {
  await assertOrderIsActiveForMutation(db, id);
  const timestamp = explicitTimestamp ?? now();
  if (enforceSalesFileScope) {
    await assertSalesScopedFileIds(db, fileIds, scopeSalespersonId ?? salespersonId, { orderId: id });
  }
  const updateField = getUnreadOtherField(actorType);
  const statements = [];
  const normalizedStatus =
    status !== undefined ? normalizeOrderStatus(status) || status : undefined;
  const { states: orderLineStates, linesByOrderId } = await prefetchOrderLineSnapshots(db, [id]);
  const demandLines = status !== undefined ? linesByOrderId.get(id) || [] : undefined;
  const primaryOrderLineState = getPrefetchedOrderLineState(orderLineStates, id);
  const currentOrder = await db
    .prepare('SELECT status, variant_id, quantity FROM orders WHERE id = ?')
    .bind(id)
    .first();

  const normalizedExpectedStatus =
    expectedCurrentStatus !== undefined && expectedCurrentStatus !== null
      ? normalizeOrderStatus(expectedCurrentStatus) || expectedCurrentStatus
      : null;
  if (
    normalizedExpectedStatus &&
    normalizeOrderStatus(currentOrder?.status) !== normalizedExpectedStatus
  ) {
    throw new ConflictError('order status was modified concurrently');
  }

  const rawLines = Array.isArray(newData?.lines) ? newData.lines.filter(Boolean) : [];
  const hasExplicitLines =
    explicitLineMutation === undefined
      ? rawLines.length > 0
      : Boolean(explicitLineMutation) && rawLines.length > 0;
  let lineIdOwnerById = null;
  if (hasExplicitLines) {
    // 查询所有候选行主键在当前表中的归属：允许本订单已有 ID 和全新 ID，仅拦截其他订单正在占用的 ID
    const candidateIds = [...new Set(rawLines.map((row) => row?.id || null).filter(Boolean))];
    lineIdOwnerById = new Map();
    for (let offset = 0; offset < candidateIds.length; offset += 90) {
      const chunk = candidateIds.slice(offset, offset + 90);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => '?').join(',');
      const { results: ownerRows = [] } = await db
        .prepare(`SELECT id, order_id FROM order_lines WHERE id IN (${placeholders})`)
        .bind(...chunk)
        .all();
      for (const row of ownerRows || []) {
        lineIdOwnerById.set(row.id, row.order_id);
      }
    }
  }
  const normalizedLines = hasExplicitLines
    ? buildCreateLines({
        lines: rawLines,
        data: newData,
        quantity: newData?.quantity,
        productId,
        variantId,
        mainImageId: Array.isArray(fileIds) && fileIds.length > 0 ? fileIds[0] : undefined,
      }).map((line, index) => {
        const candidateId = rawLines[index]?.id || line.id;
        const ownerOrderId = candidateId ? lineIdOwnerById?.get(candidateId) : undefined;
        const occupiedByOtherOrder =
          ownerOrderId !== undefined && String(ownerOrderId) !== String(id);
        const nextId = candidateId && !occupiedByOtherOrder ? candidateId : generateId();
        return { ...line, id: nextId };
      })
    : [];
  const effectiveData = hasExplicitLines
    ? buildHeaderDataFromLines(newData, normalizedLines)
    : syncImplicitSingleLineData(
        newData,
        {
          productId,
          variantId,
          quantity: newData?.quantity,
          unitPrice,
        },
        primaryOrderLineState
      );
  const effectiveQuantity = hasExplicitLines
    ? normalizedLines.reduce((sum, line) => sum + normalizeQuantity(line.quantity), 0)
    : newData?.quantity;
  const effectiveProductId = hasExplicitLines && normalizedLines.length > 1 ? null : productId;
  const effectiveVariantId = hasExplicitLines && normalizedLines.length > 1 ? null : variantId;

  const normalizedCurrentStatus = normalizeOrderStatus(currentOrder?.status);
  const statusTransitioned =
    status !== undefined &&
    normalizedStatus !== undefined &&
    normalizedCurrentStatus !== normalizedStatus;

  if (status !== undefined) {
    await assertOrderStatusCompatibleWithLines(db, id, normalizedStatus, orderLineStates);
    if (currentOrder?.status) {
      assertOrderStatusTransition(currentOrder.status, normalizedStatus, { forceStatusTransition });
    }
  }

  const { summaryName, summaryBrand, summarySku } = deriveOrderSummaryFields(effectiveData);
  const deadlineDate = extractDeadlineDate(effectiveData);
  const colsToUpdate = [
    'current_data = ?',
    `${updateField} = 1`,
    'updated_at = ?',
    'summary_name = ?',
    'summary_brand = ?',
    'summary_sku = ?',
    'deadline_date = ?',
  ];
  const params = [
    JSON.stringify(effectiveData),
    timestamp,
    summaryName,
    summaryBrand,
    summarySku,
    deadlineDate,
  ];

  if (effectiveQuantity !== undefined) {
    colsToUpdate.push('quantity = ?');
    params.push(effectiveQuantity);
  }
  if (effectiveProductId !== undefined) {
    colsToUpdate.push('product_id = ?');
    params.push(effectiveProductId);
  }
  if (effectiveVariantId !== undefined) {
    colsToUpdate.push('variant_id = ?');
    params.push(effectiveVariantId === '' ? null : effectiveVariantId);
  }
  if (salespersonId !== undefined) {
    colsToUpdate.push('salesperson_id = ?');
    params.push(salespersonId || null);
  }
  if (status !== undefined) {
    colsToUpdate.push('status = ?');
    params.push(normalizedStatus);
  }
  if (Array.isArray(fileIds)) {
    colsToUpdate.push('main_image_id = ?');
    params.push(fileIds.length > 0 ? fileIds[0] : null);
  }

  params.push(id);
  const guardStatus =
    status !== undefined ||
    normalizedExpectedStatus !== null ||
    hasExplicitLines ||
    effectiveProductId !== undefined ||
    effectiveVariantId !== undefined ||
    effectiveQuantity !== undefined ||
    unitPrice !== undefined ||
    actorType === 'sales';
  const isCancelTransition = normalizedStatus === 'void' || normalizedStatus === 'rejected';
  const isFulfilledTransition = normalizedStatus === 'fulfilled';
  let guardClause = '';
  if (guardStatus) {
    const statusGuard = buildOrderStatusEquivalenceGuard(
      normalizedExpectedStatus || currentOrder?.status || null
    );
    guardClause += statusGuard.clause;
    params.push(...statusGuard.params);
  }
  if (expectedUpdatedAt != null) {
    guardClause += ' AND updated_at = ?';
    params.push(Number(expectedUpdatedAt));
  }
  if (demandLines !== undefined) {
    const demandGuard = buildOrderDemandGuard(demandLines, currentOrder);
    guardClause += demandGuard.clause;
    params.push(...demandGuard.params);
  }
  if (isCancelTransition) {
    guardClause += CANCEL_SHIPPED_GUARD_SQL;
  }
  if (isFulfilledTransition) {
    guardClause += FULFILLED_COMPLETENESS_GUARD_SQL;
  }
  statements.push(
    db
      .prepare(
        `UPDATE orders SET ${colsToUpdate.join(', ')} WHERE id = ? AND archived_at IS NULL${guardClause}`
      )
      .bind(...params)
  );
  statements.push(buildPreviousWriteAssertionStatement(db));

  statements.push(
    createOrderPayloadUpsertStatement(db, {
      orderId: id,
      originalData: JSON.stringify(effectiveData),
      currentData: JSON.stringify(effectiveData),
      createdAt: timestamp,
      updatedAt: timestamp,
    })
  );

  const mayReduceOrderAmount =
    hasExplicitLines ||
    effectiveQuantity !== undefined ||
    unitPrice !== undefined ||
    effectiveVariantId !== undefined;

  if (hasExplicitLines) {
    if (hasOrderLineFulfillmentProgress(primaryOrderLineState)) {
      throw new ConflictError(ORDER_LINE_PROGRESS_REWRITE_CONFLICT_MESSAGE);
    }
    // ORD-04：回退当前数据库权威状态 currentOrder.status，绝不静默重置为 'pending'
    const lineStatus =
      normalizeOrderStatus(
        normalizedStatus || currentOrder?.status || effectiveData?.status || 'pending'
      ) || 'pending';
    statements.push(buildNoFulfillmentProgressAssertionStatement(db, id));
    statements.push(db.prepare('DELETE FROM order_lines WHERE order_id = ?').bind(id));
    normalizedLines.forEach((line) => {
      statements.push(
        buildOrderLineInsertStatement(db, {
          orderId: id,
          line,
          status: lineStatus,
          mainImageId: Array.isArray(fileIds)
            ? fileIds.length > 0
              ? fileIds[0]
              : null
            : undefined,
          timestamp,
        })
      );
    });
  } else {
    statements.push(
      ...(await syncCompatibilityOrderLineSnapshot(db, {
        orderId: id,
        data: effectiveData,
        productId: effectiveProductId,
        variantId: effectiveVariantId,
        quantity: effectiveQuantity,
        unitPrice,
        mainImageId: Array.isArray(fileIds) ? (fileIds.length > 0 ? fileIds[0] : null) : undefined,
        timestamp,
        prefetchedStates: orderLineStates,
      }))
    );
  }

  // ORD-03：仅当显式传入数量或从既有行/头解析到有效数量时才写入，严禁 undefined 静默归 1
  if (status !== undefined && !hasExplicitLines) {
    const resolvedLineQuantity =
      effectiveQuantity ?? primaryOrderLineState?.ordered_qty ?? currentOrder?.quantity;
    statements.push(
      ...(await buildCompatibilityLineProgressStatements(
        db,
        id,
        normalizedStatus,
        resolvedLineQuantity,
        timestamp,
        orderLineStates
      ))
    );
  }

  // ORD-04：若本次更新可能影响订单金额，同 batch 断言新净总额 >= 已收净款，否则整批回滚 409
  if (mayReduceOrderAmount) {
    statements.push(buildOrderAmountCoversPaidAssertionStatement(db, id));
  }

  if (Array.isArray(fileIds)) {
    const uniqueFileIds = [...new Set(fileIds.filter(Boolean))];
    statements.push(db.prepare('DELETE FROM order_files WHERE order_id = ?').bind(id));
    uniqueFileIds.forEach((fileId, index) => {
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO order_files (id, order_id, file_id, section, sort_order, added_at)
                     VALUES (?, ?, ?, 'product', ?, ?)`
          )
          .bind(generateId(), id, fileId, index, timestamp)
      );
    });
  }

  return {
    statements,
    timestamp,
    currentOrder,
    normalizedStatus,
    statusTransitioned,
    hasExplicitLines,
    mayReduceOrderAmount,
    effectiveData,
    effectiveQuantity,
    effectiveVariantId,
    normalizedLines,
    primaryOrderLineState,
    demandLines,
  };
}

/**
 * 将 updateComposite 的断言回滚错误诊断并映射为精确的业务错误。
 */
export async function mapUpdateCompositeBatchError(
  db,
  error,
  {
    id,
    hasExplicitLines = false,
    effectiveVariantId = undefined,
    effectiveQuantity = undefined,
    mayReduceOrderAmount = false,
    expectedUpdatedAt = undefined,
  } = {}
) {
  if (isPreviousWriteAssertionError(error)) {
    const freshOrder = await db
      .prepare('SELECT archived_at FROM orders WHERE id = ?')
      .bind(id)
      .first()
      .catch(() => null);
    if (freshOrder?.archived_at) {
      throw new BadRequestError(ARCHIVED_ORDER_MUTATION_MESSAGE);
    }
    if (hasExplicitLines) {
      const freshStates = await prefetchOrderLineStates(db, [id]).catch(() => null);
      if (hasOrderLineFulfillmentProgress(getPrefetchedOrderLineState(freshStates, id))) {
        throw new ConflictError(ORDER_LINE_PROGRESS_REWRITE_CONFLICT_MESSAGE);
      }
      const blocker = await db
        .prepare(
          `SELECT
             EXISTS (
               SELECT 1 FROM purchase_order_items poi
               LEFT JOIN purchase_orders po ON po.id = poi.po_id
               WHERE (poi.pre_order_id = ? OR poi.order_line_id IN (SELECT id FROM order_lines WHERE order_id = ?))
                 AND ((COALESCE(po.status, '') != 'cancelled' AND COALESCE(poi.display_status, 'open') != 'cancelled') OR COALESCE(poi.received_qty, 0) > 0)
             ) AS has_po,
             EXISTS (SELECT 1 FROM order_shipments WHERE order_id = ?) AS has_shipment,
             EXISTS (SELECT 1 FROM order_returns WHERE order_id = ?) AS has_return`
        )
        .bind(id, id, id, id)
        .first()
        .catch(() => null);
      if (blocker?.has_po || blocker?.has_shipment || blocker?.has_return) {
        throw new ConflictError(ORDER_LINE_PROGRESS_REWRITE_CONFLICT_MESSAGE);
      }
    }
    if (!hasExplicitLines && effectiveVariantId !== undefined) {
      const freshStates = await prefetchOrderLineStates(db, [id]).catch(() => null);
      if (hasOrderLineFulfillmentProgress(getPrefetchedOrderLineState(freshStates, id))) {
        throw new ConflictError('订单行存在履约进度，无法更换绑定变体，请先调整履约记录');
      }
    }
    if (!hasExplicitLines && effectiveQuantity !== undefined) {
      const freshStates = await prefetchOrderLineStates(db, [id]).catch(() => null);
      const freshLine = getPrefetchedOrderLineState(freshStates, id);
      if (
        Number(freshLine?.total_shipped_qty) > 0 ||
        Number(freshLine?.total_reserved_qty) > 0 ||
        Number(freshLine?.total_received_qty) > 0
      ) {
        const received = Number(freshLine?.total_received_qty) || 0;
        const reserved = Number(freshLine?.total_reserved_qty) || 0;
        const shipped = Number(freshLine?.total_shipped_qty) || 0;
        if (Number(effectiveQuantity) < Math.max(received, reserved, shipped)) {
          throw new ConflictError(
            `订单数量不能低于履约进度（已收货 ${received}/已预留 ${reserved}/已发货 ${shipped} 件），请先调整履约记录`
          );
        }
      }
    }
    if (mayReduceOrderAmount) {
      const paidRow = await db
        .prepare('SELECT COALESCE(SUM(amount), 0) AS net_paid FROM payments WHERE order_id = ?')
        .bind(id)
        .first()
        .catch(() => null);
      if (Number(paidRow?.net_paid || 0) > 0) {
        throw new ConflictError(ORDER_AMOUNT_BELOW_PAID_CONFLICT_MESSAGE);
      }
    }
    if (expectedUpdatedAt != null) {
      throw new ConflictError('订单已被其他用户修改，请刷新后重试（乐观并发冲突）');
    }
  }
  normalizeGuardedOrderUpdateError(error);
}

/**
 * 原子更新订单核心字段（status/current_data/绑定/文件）
 */
export async function updateComposite(db, payload) {
  const prepared = await prepareUpdateCompositeStatements(db, payload);
  assertSingleBatchAtomicity(prepared.statements.length, '订单更新');
  try {
    await executeAtomicBatch(db, prepared.statements);
  } catch (error) {
    await mapUpdateCompositeBatchError(db, error, {
      id: payload.id,
      hasExplicitLines: prepared.hasExplicitLines,
      effectiveVariantId: prepared.effectiveVariantId,
      effectiveQuantity: prepared.effectiveQuantity,
      mayReduceOrderAmount: prepared.mayReduceOrderAmount,
      expectedUpdatedAt: payload.expectedUpdatedAt,
    });
  }
  return {
    success: true,
    transitioned: prepared.statusTransitioned,
    fromStatus: normalizeOrderStatus(prepared.currentOrder?.status) || null,
    toStatus: prepared.normalizedStatus ?? normalizeOrderStatus(prepared.currentOrder?.status) ?? null,
  };
}

/**
 * 构建单订单状态流转语句组（ORD-02：强制校验 expectedCurrentStatus、from===to 短路无副作用）。
 */
export async function prepareUpdateStatusStatements(db, id, newStatus, actorType, options = {}) {
  const {
    forceStatusTransition = false,
    expectedCurrentStatus = undefined,
    timestamp: explicitTimestamp = undefined,
  } = options;
  const timestamp = explicitTimestamp ?? now();
  const updateField = getUnreadOtherField(actorType);
  const normalizedNextStatus = normalizeOrderStatus(newStatus);
  const { states: orderLineStates, linesByOrderId } = await prefetchOrderLineSnapshots(db, [id]);
  await assertOrderStatusCompatibleWithLines(db, id, normalizedNextStatus, orderLineStates);
  const currentOrder = await db
    .prepare('SELECT status, variant_id, quantity, archived_at FROM orders WHERE id = ?')
    .bind(id)
    .first();
  if (!currentOrder?.status) {
    throw new ConflictError('order status was modified concurrently');
  }
  if (currentOrder.archived_at) {
    throw new BadRequestError(ARCHIVED_ORDER_MUTATION_MESSAGE);
  }
  const normalizedCurrentStatus = normalizeOrderStatus(currentOrder.status) || currentOrder.status;
  const normalizedExpectedStatus =
    expectedCurrentStatus !== undefined && expectedCurrentStatus !== null
      ? normalizeOrderStatus(expectedCurrentStatus) || expectedCurrentStatus
      : null;
  if (normalizedExpectedStatus && normalizedCurrentStatus !== normalizedExpectedStatus) {
    throw new ConflictError('order status was modified concurrently');
  }
  assertOrderStatusTransition(normalizedCurrentStatus, normalizedNextStatus, {
    forceStatusTransition,
  });

  // ORD-02：等值状态转换短路无副作用（不写库、不触发 DemandService 与重复时间轴）
  if (normalizedCurrentStatus === normalizedNextStatus) {
    return {
      transitioned: false,
      fromStatus: normalizedCurrentStatus,
      toStatus: normalizedNextStatus,
      currentOrder,
      orderLineStates,
      timestamp,
      statements: [],
    };
  }

  const isCancelTransition =
    normalizedNextStatus === 'void' || normalizedNextStatus === 'rejected';
  const isFulfilledTransition = normalizedNextStatus === 'fulfilled';
  const extraGuards =
    (isCancelTransition ? CANCEL_SHIPPED_GUARD_SQL : '') +
    (isFulfilledTransition ? FULFILLED_COMPLETENESS_GUARD_SQL : '');
  const guardedStatus = normalizedExpectedStatus || currentOrder.status;
  const statusGuard = buildOrderStatusEquivalenceGuard(guardedStatus);
  const demandLines = linesByOrderId.get(id) || [];
  const demandGuard = buildOrderDemandGuard(demandLines, currentOrder);
  const statusUpdateStatement = db
    .prepare(
      `
      UPDATE orders
      SET status = ?, ${updateField} = 1, updated_at = ?
      WHERE id = ?${statusGuard.clause} AND archived_at IS NULL${extraGuards}${demandGuard.clause}
      `
    )
    .bind(normalizedNextStatus, timestamp, id, ...statusGuard.params, ...demandGuard.params);

  const primaryLine = getPrefetchedOrderLineState(orderLineStates, id);
  const lineProgressStatements = await buildCompatibilityLineProgressStatements(
    db,
    id,
    normalizedNextStatus,
    primaryLine?.ordered_qty ?? currentOrder?.quantity,
    timestamp,
    orderLineStates
  );

  return {
    transitioned: true,
    fromStatus: normalizedCurrentStatus,
    toStatus: normalizedNextStatus,
    currentOrder,
    orderLineStates,
    demandLines,
    timestamp,
    statements: [
      statusUpdateStatement,
      buildPreviousWriteAssertionStatement(db),
      ...lineProgressStatements,
    ],
  };
}

/**
 * 更新订单状态
 */
export async function updateStatus(db, id, newStatus, actorType, options = {}) {
  const prepared = await prepareUpdateStatusStatements(db, id, newStatus, actorType, options);
  if (!prepared.transitioned) {
    return {
      success: true,
      transitioned: false,
      fromStatus: prepared.fromStatus,
      toStatus: prepared.toStatus,
      meta: { changes: 0 },
    };
  }
  assertSingleBatchAtomicity(prepared.statements.length, '更新订单状态');

  try {
    await executeAtomicBatch(db, prepared.statements);
  } catch (error) {
    if (isPreviousWriteAssertionError(error)) {
      throw new ConflictError('order status was modified concurrently');
    }
    throw error;
  }
  return {
    success: true,
    transitioned: true,
    fromStatus: prepared.fromStatus,
    toStatus: prepared.toStatus,
    meta: { changes: 1 },
  };
}

/**
 * 更新订单关联的文件（单 batch 合并归档守卫、去重删除和插入）
 */
export async function updateFiles(db, orderId, fileIds) {
  const timestamp = now();
  const uniqueFileIds = [...new Set((Array.isArray(fileIds) ? fileIds : []).filter(Boolean))];
  const statements = [
    db
      .prepare('UPDATE orders SET updated_at = ? WHERE id = ? AND archived_at IS NULL')
      .bind(timestamp, orderId),
    buildPreviousWriteAssertionStatement(db),
    db.prepare('DELETE FROM order_files WHERE order_id = ?').bind(orderId),
  ];

  uniqueFileIds.forEach((fileId, index) => {
    statements.push(
      db
        .prepare(
          `
            INSERT OR IGNORE INTO order_files (id, order_id, file_id, section, sort_order, added_at)
            VALUES (?, ?, ?, 'product', ?, ?)
          `
        )
        .bind(generateId(), orderId, fileId, index, timestamp)
    );
  });

  assertSingleBatchAtomicity(statements.length, '更新订单附件');
  try {
    await executeAtomicBatch(db, statements);
  } catch (error) {
    if (isPreviousWriteAssertionError(error)) {
      const fresh = await db
        .prepare('SELECT archived_at FROM orders WHERE id = ?')
        .bind(orderId)
        .first()
        .catch(() => null);
      if (fresh?.archived_at) {
        throw new BadRequestError(ARCHIVED_ORDER_MUTATION_MESSAGE);
      }
      throw new ConflictError('订单不存在或已被并发修改，请刷新后重试');
    }
    throw error;
  }
}

/**
 * 构建批量状态更新的原子语句组（ORD-02：校验 expectedStatusById、等值短路跳过无副作用）。
 */
export async function prepareBatchUpdateStatusStatements(
  db,
  timelineRepo,
  ids,
  newStatus,
  timeline,
  options = {}
) {
  const {
    forceStatusTransition = false,
    expectedStatusById = null,
    timestamp: explicitTimestamp = undefined,
  } = options;
  const uniqueIds = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))];
  if (uniqueIds.length === 0) {
    return {
      statements: [],
      transitionedOrders: [],
      skippedOrders: [],
      existingOrders: [],
      orderLineStates: new Map(),
      timestamp: explicitTimestamp ?? now(),
    };
  }

  const maxAtomicOrders = timeline
    ? Math.floor(D1_MAX_BATCH_SIZE / 5)
    : Math.floor(D1_MAX_BATCH_SIZE / 4);
  if (uniqueIds.length > maxAtomicOrders) {
    throw new BadRequestError(
      `单次批量更新订单数量过多（${uniqueIds.length} 单，单事务上限 ${maxAtomicOrders} 单），请分批提交`
    );
  }

  const timestamp = explicitTimestamp ?? now();
  const normalizedNextStatus = normalizeOrderStatus(newStatus);
  const existingOrders = [];
  for (const idChunk of chunkArray(uniqueIds, 90)) {
    const placeholders = idChunk.map(() => '?').join(',');
    const { results = [] } = await db
      .prepare(
        `SELECT id, order_no, salesperson_id, status, variant_id, quantity, archived_at FROM orders WHERE id IN (${placeholders})`
      )
      .bind(...idChunk)
      .all();
    existingOrders.push(...results);
  }
  const archivedOrder = existingOrders.find((row) => row.archived_at);
  if (archivedOrder) {
    throw new BadRequestError(ARCHIVED_ORDER_MUTATION_MESSAGE);
  }
  const orderMap = new Map((existingOrders || []).map((row) => [row.id, row]));
  const { states: orderLineStates, linesByOrderId } = await prefetchOrderLineSnapshots(db, uniqueIds);

  const expectedStatusLookup =
    expectedStatusById instanceof Map
      ? expectedStatusById
      : expectedStatusById && typeof expectedStatusById === 'object'
        ? new Map(Object.entries(expectedStatusById))
        : null;

  for (const id of uniqueIds) {
    const order = orderMap.get(id);
    if (expectedStatusLookup && expectedStatusLookup.has(id)) {
      const expectedStatus = normalizeOrderStatus(expectedStatusLookup.get(id));
      const actualStatus = normalizeOrderStatus(order?.status);
      if (expectedStatus && actualStatus !== expectedStatus) {
        throw new ConflictError('订单状态已被并发修改，请刷新后重试');
      }
    }
    await assertOrderStatusCompatibleWithLines(db, id, normalizedNextStatus, orderLineStates);
    if (order?.status) {
      assertOrderStatusTransition(order.status, normalizedNextStatus, { forceStatusTransition });
    }
  }

  const isCancelTransition =
    normalizedNextStatus === 'void' || normalizedNextStatus === 'rejected';
  const isFulfilledTransition = normalizedNextStatus === 'fulfilled';
  const extraGuards =
    (isCancelTransition ? CANCEL_SHIPPED_GUARD_SQL : '') +
    (isFulfilledTransition ? FULFILLED_COMPLETENESS_GUARD_SQL : '');

  const statementGroups = [];
  const transitionedOrders = [];
  const skippedOrders = [];

  for (const id of uniqueIds) {
    const order = orderMap.get(id);
    const currentStatus = normalizeOrderStatus(order?.status);
    if (currentStatus && currentStatus === normalizedNextStatus) {
      skippedOrders.push(order);
      continue;
    }

    const statements = [];
    const guardedStatus =
      (expectedStatusLookup && expectedStatusLookup.has(id)
        ? normalizeOrderStatus(expectedStatusLookup.get(id)) || expectedStatusLookup.get(id)
        : null) ||
      order?.status ||
      null;
    const statusGuard = buildOrderStatusEquivalenceGuard(guardedStatus);
    const demandGuard = buildOrderDemandGuard(linesByOrderId.get(id) || [], order);

    statements.push(
      db
        .prepare(
          `
          UPDATE orders SET status = ?, unread_by_sales = 1, updated_at = ?
          WHERE id = ?${statusGuard.clause} AND archived_at IS NULL${extraGuards}${demandGuard.clause}
          `
        )
        .bind(normalizedNextStatus, timestamp, id, ...statusGuard.params, ...demandGuard.params)
    );
    statements.push(buildPreviousWriteAssertionStatement(db));
    const primaryLine = getPrefetchedOrderLineState(orderLineStates, id);
    statements.push(
      ...(await buildCompatibilityLineProgressStatements(
        db,
        id,
        normalizedNextStatus,
        primaryLine?.ordered_qty ?? order?.quantity,
        timestamp,
        orderLineStates
      ))
    );

    if (timeline && timelineRepo) {
      const stmt = timelineRepo.createInsertStatement(id, {
        actionType: 'status_changed',
        oldValue: guardedStatus,
        newValue: normalizedNextStatus,
        ...timeline,
        orderId: id,
      });
      if (stmt) statements.push(stmt);
    }
    statementGroups.push(statements);
    transitionedOrders.push(order || { id, status: guardedStatus });
  }

  return {
    statements: statementGroups.flat(),
    transitionedOrders,
    skippedOrders,
    existingOrders,
    orderLineStates,
    linesByOrderId,
    timestamp,
  };
}

/**
 * 批量更新订单状态（单 batch 原子提交）
 */
export async function batchUpdateStatus(db, timelineRepo, ids, newStatus, timeline, options = {}) {
  const prepared = await prepareBatchUpdateStatusStatements(
    db,
    timelineRepo,
    ids,
    newStatus,
    timeline,
    options
  );
  if (prepared.statements.length === 0) {
    return {
      success: true,
      transitionedIds: [],
      skippedIds: prepared.skippedOrders.map((o) => o?.id).filter(Boolean),
    };
  }
  assertSingleBatchAtomicity(prepared.statements.length, '批量更新订单状态');

  try {
    await executeAtomicBatch(db, prepared.statements);
  } catch (error) {
    normalizeGuardedOrderUpdateError(error, {
      message: '订单状态已变化、已归档或发货进度已变更，请刷新后重试',
    });
  }
  return {
    success: true,
    transitionedIds: prepared.transitionedOrders.map((o) => o?.id).filter(Boolean),
    skippedIds: prepared.skippedOrders.map((o) => o?.id).filter(Boolean),
  };
}
