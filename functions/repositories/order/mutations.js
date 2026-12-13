/**
 * 订单变更操作 (Order Mutations)
 * ==============================
 *
 * 封装所有订单相关的 INSERT/UPDATE/DELETE 操作
 *
 * @module repositories/order/mutations
 */

import { generateId, now } from '../../api/utils/id.js';
import { assertOrderStatusTransition } from '../../api/utils/order-state-machine.js';
import { chunkArray, executeBatchChunks } from '../../lib/db/batch.js';
import { D1_MAX_BATCH_SIZE } from '../../api/utils/constants.js';
import { BadRequestError, ConflictError } from '../../lib/hono/errors.js';
import {
  getPrefetchedOrderLineState,
  prefetchOrderLineStates,
} from './line-prefetch.js';
import { createOrderPayloadUpsertStatement, deriveOrderSummaryFields } from './payloads.js';
import { normalizeOrderStatus } from './helpers.js';
import {
  INSUFFICIENT_VARIANT_STOCK_ERROR,
  ORDER_SHIPPED_VOID_GUARD_ERROR,
  ORDER_DELIVERED_COMPLETENESS_ERROR,
  ARCHIVED_ORDER_MUTATION_MESSAGE,
  ORDER_LINE_PROGRESS_REWRITE_CONFLICT_MESSAGE,
  assertOrderIsActiveForMutation,
  buildPreviousWriteAssertionStatement,
  buildNoFulfillmentProgressAssertionStatement,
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

// 重新导出生命周期操作，保持现有 API 不变
//（F13 清理：旧 updateData 已删除——无生产调用方，功能由 updateComposite 覆盖）
export { archive, restore, deleteWithRelations, markAsRead, setUnread } from './mutations-lifecycle.js';

// 重新导出常量，保持现有 API 不变
export { INSUFFICIENT_VARIANT_STOCK_ERROR, ORDER_SHIPPED_VOID_GUARD_ERROR, ORDER_DELIVERED_COMPLETENESS_ERROR };

/**
 * 创建新订单
 * @param {D1Database} db
 * @param {Object} timelineRepo - OrderTimelineRepository 实例
 * @param {Object} data
 * @returns {Promise<Object>}
 */
export async function create(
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
  }
) {
  const timestamp = now();
  if (enforceSalesFileScope) {
    await assertSalesScopedFileIds(db, fileIds, salespersonId);
  }
  const normalizedStoreId = storeId ? String(storeId).trim() : null;
  const normalizedStoreName = storeNameSnapshot ? String(storeNameSnapshot).trim() : null;
  const normalizedLines = buildCreateLines({
    lines,
    data,
    quantity,
    productId,
    variantId,
    mainImageId,
  });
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

  // 1. 单语句原子插入订单并固化不可变 store_id + store_name_snapshot（零额外 D1 往返）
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

  // 2. 关联文件
  fileIds.forEach((fileId, index) => {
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

  // 3. 记录时间轴
  if (timeline) {
    const stmt = timelineRepo.createInsertStatement(id, timeline);
    if (stmt) batchStatements.push(stmt);
  }

  // B17：跨块非原子（executeBatchChunks 每块独立事务），大订单中途失败会留下
  // "订单已建、行不全"的悬挂——超限直接拒绝，与收货命令 countReceiptWriteStatements
  // 的做法一致。开销：订单 1 + 明细 N + payload 1 + 文件 F + 时间轴 ≤1 条语句
  assertSingleBatchAtomicity(batchStatements.length, '订单创建');
  await executeBatchChunks(db, batchStatements);
  return { id, orderNo };
}

/**
 * B17：组合写入（订单头 + 行 + 文件）必须落在单个 D1 batch 内才算原子。
 * 超限直接拒绝（400），不静默分块——分块失败会产生"头已写、行不全"的
 * 悬挂数据，且无事务可回滚。
 */
function assertSingleBatchAtomicity(statementCount, operationLabel) {
  if (statementCount > D1_MAX_BATCH_SIZE) {
    throw new BadRequestError(
      `${operationLabel}内容过大（${statementCount} 条写入语句超出单事务上限 ${D1_MAX_BATCH_SIZE}），` +
        '请减少订单明细或附件数量后提交'
    );
  }
}

/**
 * 原子更新订单核心字段（status/current_data/绑定/文件）
 * 所有核心写入在一个 batch 中执行，避免部分成功导致不一致。
 * @param {D1Database} db
 * @param {Object} payload
 * @param {string} payload.id
 * @param {'admin'|'sales'} payload.actorType
 * @param {Object} payload.newData
 * @param {string|undefined|null} [payload.productId]
 * @param {string|undefined|null} [payload.variantId]
 * @param {string|undefined} [payload.status]
 * @param {Array<string>|undefined} [payload.fileIds]
 */
export async function updateComposite(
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
    status = undefined,
    fileIds = undefined,
    forceStatusTransition = false,
    inventoryService: _inventoryService = undefined,
    enforceSalesFileScope = false,
    expectedUpdatedAt = undefined,
  }
) {
  await assertOrderIsActiveForMutation(db, id);
  const timestamp = now();
  if (enforceSalesFileScope) {
    await assertSalesScopedFileIds(db, fileIds, salespersonId, { orderId: id });
  }
  const updateField = getUnreadOtherField(actorType);
  const statements = [];
  const normalizedStatus =
    status !== undefined ? normalizeOrderStatus(status) || status : undefined;
  const orderLineStates = await prefetchOrderLineStates(db, [id]);
  const primaryOrderLineState = getPrefetchedOrderLineState(orderLineStates, id);
  // 读取当前状态基线：既用于状态机校验，也作为 UPDATE 的乐观锁守卫（C-H3）——
  // 校验与写入之间的并发状态翻转会使 changes()=0、断言语句失败并回滚整个 batch，
  // 堵住"陈旧读通过校验后覆盖写"的状态机绕过窗口
  const currentOrder = await db
    .prepare('SELECT status, variant_id, quantity FROM orders WHERE id = ?')
    .bind(id)
    .first();
  const rawLines = Array.isArray(newData?.lines) ? newData.lines.filter(Boolean) : [];
  const hasExplicitLines =
    explicitLineMutation === undefined
      ? rawLines.length > 0
      : Boolean(explicitLineMutation) && rawLines.length > 0;
  const normalizedLines = hasExplicitLines
    ? buildCreateLines({
        lines: rawLines,
        data: newData,
        quantity: newData?.quantity,
        productId,
        variantId,
        mainImageId: Array.isArray(fileIds) && fileIds.length > 0 ? fileIds[0] : undefined,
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
        },
        primaryOrderLineState
      );
  const effectiveQuantity = hasExplicitLines
    ? normalizedLines.reduce((sum, line) => sum + normalizeQuantity(line.quantity), 0)
    : newData?.quantity;
  const effectiveProductId = hasExplicitLines && normalizedLines.length > 1 ? null : productId;
  const effectiveVariantId = hasExplicitLines && normalizedLines.length > 1 ? null : variantId;

  if (status !== undefined) {
    await assertOrderStatusCompatibleWithLines(db, id, normalizedStatus, orderLineStates);
    if (currentOrder?.status) {
      assertOrderStatusTransition(currentOrder.status, normalizedStatus, { forceStatusTransition });
    }
    // 注意：库存变更已迁移至行级命令 (lines.js)，此处不再处理 order-level stock delta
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
  // 状态守卫（C-H3 & P1-12）：凡涉及状态、行结构、商品/变体绑定、数量、单价或销售端编辑，
  // 一律以读取到的状态基线做乐观锁，防止并发推进状态后被旧读越权覆写。
  const guardStatus =
    status !== undefined ||
    hasExplicitLines ||
    effectiveProductId !== undefined ||
    effectiveVariantId !== undefined ||
    effectiveQuantity !== undefined ||
    unitPrice !== undefined ||
    actorType === 'sales';
  const isCancelTransition = normalizedStatus === 'void' || normalizedStatus === 'rejected';
  const isFulfilledTransition = normalizedStatus === 'fulfilled';
  let guardClause = guardStatus ? ' AND status = ?' : '';
  if (guardStatus) {
    params.push(currentOrder?.status ?? null);
  }
  if (expectedUpdatedAt != null) {
    guardClause += ' AND updated_at = ?';
    params.push(Number(expectedUpdatedAt));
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

  if (hasExplicitLines) {
    // C-H3：结构化重写 = DELETE 全部行后重插（履约计数清零、allocation/shipment
    // 级联蒸发）。任何行存在履约进度时必须拒绝，否则并发发货会被"重插后
    // shipped_qty=0"无声吞掉，进而二次发货、重复扣库存。有进度的订单只能
    // 通过行级命令（unship/release）清理后再做结构编辑
    if (hasOrderLineFulfillmentProgress(primaryOrderLineState)) {
      throw new ConflictError(ORDER_LINE_PROGRESS_REWRITE_CONFLICT_MESSAGE);
    }
    const lineStatus =
      normalizeOrderStatus(normalizedStatus || effectiveData?.status || 'pending') || 'pending';
    // 窄竞态守卫：上面的预读与 batch 执行之间，并发的行级命令（如 shipLine）
    // 提交的进度对预读不可见。batch 内断言语句在执行时以权威数据复核，
    // 命中进度即抛错回滚整个 batch，DELETE 不会执行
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

  if (status !== undefined && !hasExplicitLines) {
    statements.push(
      ...(await buildCompatibilityLineProgressStatements(
        db,
        id,
        normalizedStatus,
        effectiveQuantity,
        timestamp,
        orderLineStates
      ))
    );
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

  // B17：与 create() 同理，组合更新必须单事务原子
  assertSingleBatchAtomicity(statements.length, '订单更新');
  try {
    await executeBatchChunks(db, statements);
  } catch (error) {
    if (isPreviousWriteAssertionError(error)) {
      // 行进度断言与状态守卫失败同样表现为 malformed JSON 断言错误：
      // 先检查归档态，再按履约冲突 / 乐观锁冲突精确区分错误类型与提示
      const freshOrder = await db
        .prepare('SELECT archived_at FROM orders WHERE id = ?')
        .bind(id)
        .first()
        .catch(() => null);
      if (freshOrder?.archived_at) {
        throw new BadRequestError(ARCHIVED_ORDER_MUTATION_MESSAGE);
      }
      if (hasExplicitLines) {
        const freshStates = await prefetchOrderLineStates(db, [id]);
        if (hasOrderLineFulfillmentProgress(getPrefetchedOrderLineState(freshStates, id))) {
          throw new ConflictError(ORDER_LINE_PROGRESS_REWRITE_CONFLICT_MESSAGE);
        }
      }
      if (!hasExplicitLines && effectiveVariantId !== undefined) {
        const freshStates = await prefetchOrderLineStates(db, [id]);
        if (hasOrderLineFulfillmentProgress(getPrefetchedOrderLineState(freshStates, id))) {
          throw new ConflictError('订单行存在履约进度，无法更换绑定变体，请先调整履约记录');
        }
      }
      if (!hasExplicitLines && effectiveQuantity !== undefined) {
        const freshStates = await prefetchOrderLineStates(db, [id]);
        const freshLine = getPrefetchedOrderLineState(freshStates, id);
        if (
          Number(freshLine?.total_shipped_qty) > 0 ||
          Number(freshLine?.total_reserved_qty) > 0 ||
          Number(freshLine?.total_received_qty) > 0
        ) {
          const received = Number(freshLine?.total_received_qty) || 0;
          const reserved = Number(freshLine?.total_reserved_qty) || 0;
          const shipped = Number(freshLine?.total_shipped_qty) || 0;
          throw new ConflictError(
            `订单数量不能低于履约进度（已收货 ${received}/已预留 ${reserved}/已发货 ${shipped} 件），请先调整履约记录`
          );
        }
      }
      if (expectedUpdatedAt != null) {
        throw new ConflictError('订单已被其他用户修改，请刷新后重试（乐观并发冲突）');
      }
    }
    normalizeGuardedOrderUpdateError(error);
  }
  return { success: true };
}

/**
 * 更新订单状态
 * @param {D1Database} db
 * @param {string} id
 * @param {string} newStatus
 * @param {'admin'|'sales'} actorType
 */
export async function updateStatus(db, id, newStatus, actorType, options = {}) {
  const { forceStatusTransition = false, expectedCurrentStatus = undefined } = options;
  const timestamp = now();
  const updateField = getUnreadOtherField(actorType);
  const normalizedNextStatus = normalizeOrderStatus(newStatus);
  const orderLineStates = await prefetchOrderLineStates(db, [id]);
  await assertOrderStatusCompatibleWithLines(db, id, normalizedNextStatus, orderLineStates);
  const currentOrder = await db
    .prepare('SELECT status, variant_id, quantity, archived_at FROM orders WHERE id = ?')
    .bind(id)
    .first();
  if (!currentOrder?.status) {
    throw new ConflictError('order status was modified concurrently');
  }
  if (currentOrder.archived_at) {
    throw new BadRequestError('订单已归档，请先恢复后再修改');
  }
  const normalizedExpectedStatus =
    expectedCurrentStatus !== undefined && expectedCurrentStatus !== null
      ? normalizeOrderStatus(expectedCurrentStatus) || expectedCurrentStatus
      : null;
  if (normalizedExpectedStatus && currentOrder.status !== normalizedExpectedStatus) {
    throw new ConflictError('order status was modified concurrently');
  }
  if (currentOrder?.status) {
    assertOrderStatusTransition(currentOrder.status, normalizedNextStatus, {
      forceStatusTransition,
    });
  }
  // 注意：库存变更已迁移至行级命令 (lines.js)，此处不再处理 order-level stock delta

  // 状态更新与行进度重写合并到单个 batch，保证原子性：
  // 流转至 void/rejected 时在 SQL 层原子复核无已发货行；流转至 fulfilled 时在 SQL 层原子复核全量已发货。
  const isCancelTransition =
    normalizedNextStatus === 'void' || normalizedNextStatus === 'rejected';
  const isFulfilledTransition = normalizedNextStatus === 'fulfilled';
  const extraGuards =
    (isCancelTransition ? CANCEL_SHIPPED_GUARD_SQL : '') +
    (isFulfilledTransition ? FULFILLED_COMPLETENESS_GUARD_SQL : '');
  const guardedStatus = normalizedExpectedStatus || currentOrder.status;
  const statusUpdateStatement = db
    .prepare(
      `
      UPDATE orders
      SET status = ?, ${updateField} = 1, updated_at = ?
      WHERE id = ? AND status = ? AND archived_at IS NULL${extraGuards}
      `
    )
    .bind(normalizedNextStatus, timestamp, id, guardedStatus);

  const lineProgressStatements = await buildCompatibilityLineProgressStatements(
    db,
    id,
    normalizedNextStatus,
    currentOrder?.quantity,
    timestamp,
    orderLineStates
  );

  const statusStatements = [
    statusUpdateStatement,
    buildPreviousWriteAssertionStatement(db),
    ...lineProgressStatements,
  ];
  assertSingleBatchAtomicity(statusStatements.length, '更新订单状态');

  try {
    await executeBatchChunks(db, statusStatements);
  } catch (error) {
    // 单订单路径在读取时已排除归档状态，断言失败只可能是并发修改了 status 或行进度：
    // 语义上属于冲突（409），而不是批量路径的"已归档"提示
    if (isPreviousWriteAssertionError(error)) {
      throw new ConflictError('order status was modified concurrently');
    }
    throw error;
  }
  return { success: true, meta: { changes: 1 } };
}

/**
 * 更新订单关联的文件 (SOTA: 使用单 batch 合并归档守卫、去重删除和插入)
 * @param {D1Database} db
 * @param {string} orderId
 * @param {Array<string>} fileIds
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
    await executeBatchChunks(db, statements);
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
 * 批量更新订单状态
 * @param {D1Database} db
 * @param {Object} timelineRepo
 * @param {Array<string>} ids
 * @param {string} newStatus
 * @param {Object} timeline
 */
export async function batchUpdateStatus(db, timelineRepo, ids, newStatus, timeline, options = {}) {
  const { forceStatusTransition = false } = options;
  const uniqueIds = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))];
  if (uniqueIds.length === 0) return;

  // 单批硬上限：每个订单产生 4~5 条语句（UPDATE + 断言 + 行进度 + 行进度断言 + 可选时间轴），
  // 超过上限会跨 D1 100 语句上限导致非原子部分提交并跳过后续 DemandService/Outbox。
  const maxAtomicOrders = timeline
    ? Math.floor(D1_MAX_BATCH_SIZE / 5)
    : Math.floor(D1_MAX_BATCH_SIZE / 4);
  if (uniqueIds.length > maxAtomicOrders) {
    throw new BadRequestError(
      `单次批量更新订单数量过多（${uniqueIds.length} 单，单事务上限 ${maxAtomicOrders} 单），请分批提交`
    );
  }

  const timestamp = now();
  const statementGroups = [];
  const normalizedNextStatus = normalizeOrderStatus(newStatus);
  const existingOrders = [];
  for (const idChunk of chunkArray(uniqueIds, 90)) {
    const placeholders = idChunk.map(() => '?').join(',');
    const { results = [] } = await db
      .prepare(
        `SELECT id, status, variant_id, quantity, archived_at FROM orders WHERE id IN (${placeholders})`
      )
      .bind(...idChunk)
      .all();
    existingOrders.push(...results);
  }
  const archivedOrder = existingOrders.find((row) => row.archived_at);
  if (archivedOrder) {
    throw new BadRequestError('订单已归档，请先恢复后再修改');
  }
  const orderMap = new Map((existingOrders || []).map((row) => [row.id, row]));
  const orderLineStates = await prefetchOrderLineStates(db, uniqueIds);

  for (const id of uniqueIds) {
    await assertOrderStatusCompatibleWithLines(db, id, normalizedNextStatus, orderLineStates);
    const order = orderMap.get(id);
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

  for (const id of uniqueIds) {
    const order = orderMap.get(id);
    const statements = [];
    // WHERE status = ? 为乐观锁守卫：若状态已被并发修改则 changes=0，
    // 同批次的断言语句会失败并回滚，防止绕过状态机校验的非法跃迁
    statements.push(
      db
        .prepare(
          `
          UPDATE orders SET status = ?, unread_by_sales = 1, updated_at = ?
          WHERE id = ? AND status = ? AND archived_at IS NULL${extraGuards}
          `
        )
        .bind(normalizedNextStatus, timestamp, id, order?.status ?? null)
    );
    statements.push(buildPreviousWriteAssertionStatement(db));
    statements.push(
      ...(await buildCompatibilityLineProgressStatements(
        db,
        id,
        normalizedNextStatus,
        order?.quantity,
        timestamp,
        orderLineStates
      ))
    );

    if (timeline) {
      const stmt = timelineRepo.createInsertStatement(id, { ...timeline, orderId: id });
      if (stmt) statements.push(stmt);
    }
    statementGroups.push(statements);
  }

  const allStatements = statementGroups.flat();
  assertSingleBatchAtomicity(allStatements.length, '批量更新订单状态');

  try {
    await db.batch(allStatements);
  } catch (error) {
    // 批量路径的守卫失败映射到 409 ConflictError
    normalizeGuardedOrderUpdateError(error, {
      message: '订单状态已变化、已归档或发货进度已变更，请刷新后重试',
    });
  }
}
