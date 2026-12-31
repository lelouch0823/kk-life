/**
 * 订单变更辅助函数 (Order Mutation Helpers)
 * ==========================================
 *
 * 纯无副作用工具函数，供 mutations.js 和 mutations-lifecycle.js 使用
 *
 * @module repositories/order/mutation-helpers
 */

import { generateId } from '../../api/utils/id.js';
import { inClause } from '../../api/utils/sql.js';
import { toNonNegativeInt } from '../../api/utils/number.js';
import { ORDER_LINE_NET_AMOUNT_SQL } from '../../api/utils/order-amount-sql.js';
import { BadRequestError, ConflictError } from '../../lib/hono/errors.js';
import {
  buildBooleanAssertionStatement,
  buildChangesAssertionStatement,
  buildPreviousWriteAssertionStatement,
} from '../../lib/db/assertions.js';
import { isPreviousWriteAssertionError as isDbPreviousWriteAssertionError } from '../../lib/db/errors.js';
import { chunkArray } from '../../lib/db/batch.js';
import {
  normalizeOrderStatus,
  projectOrderLineStatus,
} from '../../../shared/utils/order-state-machine.js';
import { roundMoney } from '../../../shared/utils/money.js';
import {
  getPrefetchedOrderLineState,
  prefetchOrderLineStates,
} from './line-prefetch.js';
import { normalizeSnapshotText } from './helpers.js';

export { buildBooleanAssertionStatement, buildChangesAssertionStatement, buildPreviousWriteAssertionStatement };

// ── 错误消息常量 ────────────────────────────────────────────────────

export const INSUFFICIENT_VARIANT_STOCK_ERROR = 'insufficient variant stock for delivery';
export const ORDER_SHIPPED_VOID_GUARD_ERROR =
  'cannot void order while shipped line quantities remain';
export const ORDER_DELIVERED_COMPLETENESS_ERROR =
  'cannot mark order delivered until all line quantities are shipped';
export const ARCHIVED_ORDER_MUTATION_MESSAGE = '订单已归档，请先恢复后再修改';
export const ORDER_MUTATION_BATCH_SIZE = 100;

// ── 未读字段映射 ────────────────────────────────────────────────────

const UNREAD_SELF_FIELD_MAP = Object.freeze({ admin: 'unread_by_admin', sales: 'unread_by_sales' });
const UNREAD_OTHER_FIELD_MAP = Object.freeze({
  admin: 'unread_by_sales',
  sales: 'unread_by_admin',
});

export function getUnreadSelfField(actorType) {
  const field = UNREAD_SELF_FIELD_MAP[actorType];
  if (!field) throw new BadRequestError(`Invalid actorType: ${actorType}`);
  return field;
}

export function getUnreadOtherField(actorType) {
  const field = UNREAD_OTHER_FIELD_MAP[actorType];
  if (!field) throw new BadRequestError(`Invalid actorType: ${actorType}`);
  return field;
}

// ── 归档断言 ────────────────────────────────────────────────────────

export async function assertOrderIsActiveForMutation(db, id) {
  const row = await db
    .prepare('SELECT archived_at FROM orders WHERE id = ?')
    .bind(id)
    .first();
  if (row?.archived_at) {
    throw new BadRequestError(ARCHIVED_ORDER_MUTATION_MESSAGE);
  }
}

// ── 断言辅助 ────────────────────────────────────────────────────────

export function isPreviousWriteAssertionError(error) {
  return isDbPreviousWriteAssertionError(error);
}

export function normalizeGuardedOrderUpdateError(error, { message } = {}) {
  if (isPreviousWriteAssertionError(error)) {
    throw new ConflictError(message || '订单已被并发修改或状态已变化，请刷新后重试');
  }
  throw error;
}

// ── 行履约与聚合不变量守卫（ORD-04）────────────────────────────────

export const ORDER_LINE_PROGRESS_REWRITE_CONFLICT_MESSAGE =
  '订单存在采购/履约/发退货进度，不能整单重构；请先冲销相关记录或使用行级命令调整';

export const ORDER_AMOUNT_BELOW_PAID_CONFLICT_MESSAGE =
  '订单变更后净总额低于已收净款金额，操作已回滚；请先办理退款后再调减订单';

/** 订单行是否存在采购/履约进度（采购/收货/预留/发货任一数量大于 0） */
export function hasOrderLineFulfillmentProgress(state) {
  return (
    Number(state?.total_shipped_qty) > 0 ||
    Number(state?.total_reserved_qty) > 0 ||
    Number(state?.total_received_qty) > 0 ||
    Number(state?.procured_qty) > 0 ||
    Number(state?.total_procured_qty) > 0
  );
}

/**
 * ORD-04：结构化重写行（DELETE + INSERT order_lines）前的单 batch 内聚合不变量断言：
 * 1. 任意行无 shipped_qty / reserved_qty / received_qty / procured_qty > 0；
 * 2. 不存在关联本单或本单任意行的活跃采购单明细（防止 ON DELETE SET NULL 切断采购关联）；
 * 3. 不存在历史 order_shipments / order_returns 凭证（防止 ON DELETE CASCADE 销毁台账）。
 * 任一条件不满足时触发 malformed JSON 异常回滚整个 D1 batch。
 */
export function buildNoFulfillmentProgressAssertionStatement(db, orderId) {
  return buildBooleanAssertionStatement(
    db,
    `NOT EXISTS (
       SELECT 1 FROM order_lines
       WHERE order_id = ?
         AND (shipped_qty > 0 OR reserved_qty > 0 OR received_qty > 0 OR procured_qty > 0)
     )
     AND NOT EXISTS (
       SELECT 1
       FROM purchase_order_items poi
       LEFT JOIN purchase_orders po ON po.id = poi.po_id
       WHERE (
         poi.pre_order_id = ?
         OR EXISTS (SELECT 1 FROM order_lines ol WHERE ol.id = poi.order_line_id AND ol.order_id = ?)
       )
         AND (
           (COALESCE(po.status, '') != 'cancelled' AND COALESCE(poi.display_status, 'open') != 'cancelled')
           OR COALESCE(poi.received_qty, 0) > 0
         )
     )
     AND NOT EXISTS (
       SELECT 1 FROM order_shipments WHERE order_id = ?
     )
     AND NOT EXISTS (
       SELECT 1 FROM order_returns WHERE order_id = ?
     )`,
    [orderId, orderId, orderId, orderId, orderId]
  );
}

/**
 * ORD-04：订单金额变更（重写行、调减数量、改单价或换绑变体）后在同 batch 内断言：
 * 新订单净可结算金额（扣除已取消与非取消退货）>= 该订单当前净已收款金额 SUM(payments.amount)，
 * 杜绝形成 total_paid > order_amount 的非法超付/负应收态。
 */
export function buildOrderAmountCoversPaidAssertionStatement(db, orderId) {
  return buildBooleanAssertionStatement(
    db,
    `ROUND(
       COALESCE(
         (
           SELECT SUM(${ORDER_LINE_NET_AMOUNT_SQL})
           FROM order_lines ol
           LEFT JOIN product_variants pv ON pv.id = ol.variant_id
           WHERE ol.order_id = ?
         ),
         0
       ),
       2
     ) >= ROUND(
       COALESCE(
         (SELECT SUM(p.amount) FROM payments p WHERE p.order_id = ?),
         0
       ),
       2
     )`,
    [orderId, orderId]
  );
}

// ── 快照构建 ────────────────────────────────────────────────────────

const SNAPSHOT_SPEC_KEYS = [
  'category',
  'size',
  'color',
  'material',
  'brand',
  'series',
  'remark',
  'deadline',
  'stockSnapshot',
];

export function buildSnapshotSpecs(data) {
  if (!data || typeof data !== 'object') return null;
  const specs = {};
  for (const key of SNAPSHOT_SPEC_KEYS) {
    const value = data[key];
    if (value === undefined || value === null) continue;
    const normalized = typeof value === 'string' ? value.trim() : value;
    if (normalized === '' || normalized === null) continue;
    specs[key] = normalized;
  }
  return Object.keys(specs).length ? specs : null;
}

export function extractDeadlineDate(data) {
  const value = typeof data?.deadline === 'string' ? data.deadline.trim() : data?.deadline;
  return value || null;
}

// ── 行规范化 ────────────────────────────────────────────────────────

export function normalizeQuantity(quantity) {
  const parsed = Number(quantity);
  if (!Number.isFinite(parsed) || parsed <= 0) return 1;
  return Math.trunc(parsed);
}

/**
 * 严格解析可选数量：仅对显式传入的合法正数返回截断整数，缺省返回 null（绝不静默归 1）。
 */
export function parseOptionalPositiveQuantity(quantity) {
  if (quantity === undefined || quantity === null || quantity === '') return null;
  const parsed = Number(quantity);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.trunc(parsed);
}

/**
 * 手工行单价归一（整数分精度对齐 shared/utils/money.js）：
 * 未绑定变体的行允许提交单价快照（unit_price）；绑定变体的行价格以变体售价为准。
 */
export function normalizeUnitPrice(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return roundMoney(parsed);
}

export function normalizeOptionalStockSnapshot(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.trunc(parsed);
}

/** 绑定变体的行不允许携带 unitPrice（价格以变体售价为准） */
export function assertLineUnitPriceRule(line) {
  if (line?.variantId && line?.unitPrice !== undefined && line.unitPrice !== null) {
    throw new BadRequestError('绑定变体的行价格以变体售价为准，请勿提交 unitPrice');
  }
}

export function normalizeCreateLine(line = {}, fallback = {}) {
  const effectiveVariantId = line.variantId ?? fallback.variantId ?? null;
  const effectiveUnitPrice = normalizeUnitPrice(line.unitPrice ?? fallback.unitPrice);
  const stockSnapshot = normalizeOptionalStockSnapshot(
    line.stockSnapshot ?? fallback.data?.stockSnapshot
  );
  if (effectiveVariantId && effectiveUnitPrice !== null) {
    throw new BadRequestError('绑定变体的行价格以变体售价为准，请勿提交 unitPrice');
  }
  const lineData = {
    name: normalizeSnapshotText(line.name ?? line.productName, fallback.data?.name || ''),
    brand: normalizeSnapshotText(line.brand, fallback.data?.brand || ''),
    category: normalizeSnapshotText(line.category, fallback.data?.category || ''),
    series: normalizeSnapshotText(line.series, fallback.data?.series || ''),
    sku: normalizeSnapshotText(line.sku, fallback.data?.sku || ''),
    size: normalizeSnapshotText(line.size, fallback.data?.size || ''),
    color: normalizeSnapshotText(line.color, fallback.data?.color || ''),
    material: normalizeSnapshotText(line.material, fallback.data?.material || ''),
    remark: normalizeSnapshotText(line.remark, fallback.data?.remark || ''),
    deadline: normalizeSnapshotText(line.deadline, fallback.data?.deadline || ''),
  };
  if (stockSnapshot !== null) {
    lineData.stockSnapshot = stockSnapshot;
  }
  return {
    productId: line.productId ?? fallback.productId ?? null,
    variantId: effectiveVariantId,
    unitPrice: effectiveUnitPrice,
    stockSnapshot,
    mainImageId: line.mainImageId ?? fallback.mainImageId ?? null,
    quantity: normalizeQuantity(line.quantity ?? line.orderedQuantity ?? fallback.quantity ?? 1),
    data: lineData,
  };
}

export function buildCreateLines({ lines, data, quantity, productId, variantId, mainImageId }) {
  const candidateLines =
    Array.isArray(lines) && lines.length > 0 ? lines : Array.isArray(data?.lines) ? data.lines : [];
  const fallback = {
    productId: productId ?? null,
    variantId: variantId ?? null,
    mainImageId: mainImageId ?? null,
    quantity,
    data,
  };

  if (candidateLines.length > 0) {
    return candidateLines.map((line) => normalizeCreateLine(line, fallback));
  }

  return [normalizeCreateLine({}, fallback)];
}

export function serializeNormalizedLines(lines = []) {
  return lines.map((line) => ({
    name: line.data.name,
    brand: line.data.brand,
    category: line.data.category,
    series: line.data.series,
    sku: line.data.sku,
    size: line.data.size,
    color: line.data.color,
    material: line.data.material,
    remark: line.data.remark,
    deadline: line.data.deadline,
    quantity: line.quantity,
    productId: line.productId,
    variantId: line.variantId,
    unitPrice: line.unitPrice ?? null,
    ...(line.stockSnapshot !== null && line.stockSnapshot !== undefined
      ? { stockSnapshot: line.stockSnapshot }
      : {}),
  }));
}

export function buildHeaderDataFromLines(baseData = {}, normalizedLines = []) {
  const primaryLine = normalizedLines[0] || normalizeCreateLine({}, { data: baseData });
  return {
    ...baseData,
    ...primaryLine.data,
    lines: serializeNormalizedLines(normalizedLines),
  };
}

export function syncImplicitSingleLineData(
  data = {},
  { productId = undefined, variantId = undefined, quantity = undefined, unitPrice = undefined } = {},
  existingLineState = null
) {
  const rawLines = Array.isArray(data?.lines) ? data.lines.filter(Boolean) : [];
  if (rawLines.length !== 1) return data;
  if (existingLineState && Number(existingLineState.line_count ?? 0) !== 1) return data;

  const [rawLine] = rawLines;
  const resolvedVariantId = variantId !== undefined ? variantId : (rawLine.variantId ?? null);
  const resolvedUnitPrice =
    unitPrice !== undefined
      ? unitPrice
      : resolvedVariantId
        ? null
        : (rawLine.unitPrice ?? data.unitPrice ?? null);
  const normalizedLine = normalizeCreateLine(
    {},
    {
      productId: productId !== undefined ? productId : (rawLine.productId ?? null),
      variantId: resolvedVariantId,
      unitPrice: resolvedUnitPrice,
      quantity:
        quantity !== undefined
          ? quantity
          : (rawLine.quantity ?? rawLine.orderedQuantity ?? existingLineState?.ordered_qty ?? 1),
      data: {
        ...rawLine,
        ...data,
      },
    }
  );

  return {
    ...data,
    lines: serializeNormalizedLines([normalizedLine]),
  };
}

// ── 订单行状态查询 ──────────────────────────────────────────────────

export async function getOrderLineState(db, orderId, prefetchedStates = null) {
  if (!orderId) return null;
  if (prefetchedStates instanceof Map && prefetchedStates.has(orderId)) {
    return getPrefetchedOrderLineState(prefetchedStates, orderId);
  }

  const prefetched = await prefetchOrderLineStates(db, [orderId]);
  return getPrefetchedOrderLineState(prefetched, orderId);
}

export async function findOrderLineIdByOrderId(db, orderId, prefetchedStates = null) {
  if (!orderId) return null;

  const row = await getOrderLineState(db, orderId, prefetchedStates);
  if (!row?.id || Number(row.line_count ?? 1) !== 1) return null;
  return row.id || null;
}

// ── 文件权限校验 ────────────────────────────────────────────────────

export async function assertSalesScopedFileIds(db, fileIds, salespersonId, { orderId = null } = {}) {
  const normalizedIds = [...new Set((Array.isArray(fileIds) ? fileIds : []).filter(Boolean))];
  if (!salespersonId || normalizedIds.length === 0) return;

  const allRows = [];
  for (const idChunk of chunkArray(normalizedIds, 90)) {
    const { results } = await db
      .prepare(
        `SELECT
            f.id,
            f.created_by,
            EXISTS(
              SELECT 1
              FROM order_files of
              WHERE of.file_id = f.id
            ) as linked_to_any_order,
            EXISTS(
              SELECT 1
              FROM order_files of
              WHERE of.file_id = f.id
                AND of.order_id = ?
            ) as linked_to_target_order
         FROM files f
         WHERE f.id IN ${inClause(idChunk)}
           AND f.is_deleted = 0`
      )
      .bind(orderId || '', ...idChunk)
      .all();
    allRows.push(...(results || []));
  }

  const rowsById = new Map(allRows.map((row) => [row.id, row]));
  const invalidIds = normalizedIds.filter((fileId) => {
    const row = rowsById.get(fileId);
    if (!row) return true;
    if (row.linked_to_target_order) return false;
    return !(row.created_by === salespersonId && !row.linked_to_any_order);
  });

  if (invalidIds.length > 0) {
    throw new Error(`Invalid sales file scope: ${invalidIds.join(', ')}`);
  }
}

// ── 订单行数量与状态断言 ────────────────────────────────────────────

export async function getOrderLineTotals(db, orderId, prefetchedStates = null) {
  if (!orderId) {
    return {
      ordered_qty: 0,
      shipped_qty: 0,
      cancelled_qty: 0,
      line_count: 0,
    };
  }

  const summary = await getOrderLineState(db, orderId, prefetchedStates);

  return {
    ordered_qty: toNonNegativeInt(summary?.total_ordered_qty),
    shipped_qty: toNonNegativeInt(summary?.total_shipped_qty),
    cancelled_qty: toNonNegativeInt(summary?.total_cancelled_qty),
    line_count: toNonNegativeInt(summary?.line_count),
  };
}

export async function assertOrderStatusCompatibleWithLines(
  db,
  orderId,
  nextStatus,
  prefetchedStates = null
) {
  const normalizedStatus = normalizeOrderStatus(nextStatus);
  if (!normalizedStatus) return;

  const totals = await getOrderLineTotals(db, orderId, prefetchedStates);
  if (totals.line_count <= 0) return;

  const remainingQty = Math.max(totals.ordered_qty - totals.cancelled_qty, 0);
  const shippedQty = totals.shipped_qty;

  if (normalizedStatus === 'fulfilled' && shippedQty < remainingQty) {
    throw new BadRequestError(ORDER_DELIVERED_COMPLETENESS_ERROR);
  }

  if (
    (normalizedStatus === 'void' || normalizedStatus === 'rejected') &&
    shippedQty > 0
  ) {
    throw new BadRequestError(ORDER_SHIPPED_VOID_GUARD_ERROR);
  }
}

// ── 快照同步 / 进度构建 ────────────────────────────────────────────

export async function syncCompatibilityOrderLineSnapshot(
  db,
  {
    orderId,
    data,
    productId,
    variantId,
    quantity,
    unitPrice = undefined,
    mainImageId,
    timestamp,
    prefetchedStates = null,
  }
) {
  const targetLine = await getOrderLineState(db, orderId, prefetchedStates);

  if (!targetLine?.id || Number(targetLine.line_count ?? 1) !== 1) {
    return [db.prepare('SELECT 1').bind()];
  }

  const snapshotSpecs = buildSnapshotSpecs(data);
  const snapshotSpecsJson = snapshotSpecs ? JSON.stringify(snapshotSpecs) : null;
  const fields = ['snapshot_name = ?', 'snapshot_sku = ?', 'snapshot_specs = ?', 'updated_at = ?'];
  const values = [
    (data && data.name) || '',
    (data && data.sku) || null,
    snapshotSpecsJson,
    timestamp,
  ];
  let quantityFloorValue = null;
  const nextVariantId =
    variantId !== undefined ? variantId || null : (targetLine.variant_id ?? null);
  const isVariantRebind =
    variantId !== undefined && (variantId || null) !== (targetLine.variant_id ?? null);

  if (productId !== undefined) {
    fields.push('product_id = ?');
    values.push(productId ?? null);
  }
  if (variantId !== undefined) {
    fields.push('variant_id = ?');
    values.push(variantId || null);
  }
  if (unitPrice !== undefined) {
    if (unitPrice !== null && nextVariantId) {
      throw new BadRequestError('绑定变体的行价格以变体售价为准，请勿提交 unitPrice');
    }
    fields.push('unit_price = ?');
    values.push(unitPrice === null ? null : normalizeUnitPrice(unitPrice));
  } else if (isVariantRebind) {
    if (nextVariantId) {
      fields.push('unit_price = (SELECT price FROM product_variants WHERE id = ?)');
      values.push(nextVariantId);
    } else {
      fields.push('unit_price = NULL');
    }
  }
  if (mainImageId !== undefined) {
    fields.push('snapshot_image = ?');
    values.push(mainImageId || null);
  }
  if (quantity !== undefined) {
    quantityFloorValue = normalizeQuantity(quantity);
    fields.push('ordered_qty = ?');
    values.push(quantityFloorValue);
  }

  values.push(targetLine.id, orderId);

  const whereClauses = ['id = ?', 'order_id = ?'];
  if (isVariantRebind) {
    whereClauses.push(
      'COALESCE(shipped_qty, 0) = 0',
      'COALESCE(reserved_qty, 0) = 0',
      'COALESCE(received_qty, 0) = 0',
      'COALESCE(procured_qty, 0) = 0'
    );
  }
  if (quantity !== undefined) {
    whereClauses.push(
      '? >= MAX(COALESCE(shipped_qty, 0), COALESCE(reserved_qty, 0), COALESCE(received_qty, 0))'
    );
    values.push(quantityFloorValue);
  }

  const statements = [
    db
      .prepare(
        `UPDATE order_lines
           SET ${fields.join(', ')}
           WHERE ${whereClauses.join(' AND ')}`
      )
      .bind(...values),
  ];
  if (quantity !== undefined || isVariantRebind) {
    statements.push(buildPreviousWriteAssertionStatement(db));
  }
  return statements;
}

/**
 * ORD-01 & ORD-03：
 * 1. 严格按 explicitQuantity ?? existingLine.ordered_qty 解析数量，禁止 undefined 静默归 1；
 * 2. 废除 arrived 态凭空伪造 received_qty（received_qty 仅由采购收货领域服务维护）。
 */
export function deriveCompatibilityLineState(status, orderedQty, existingLine = {}) {
  const explicitOrdered = parseOptionalPositiveQuantity(orderedQty);
  const existingOrdered = parseOptionalPositiveQuantity(existingLine?.ordered_qty);
  const ordered = explicitOrdered ?? existingOrdered;
  if (ordered === null) {
    throw new BadRequestError('无法确定订单行数量');
  }

  const normalizedStatus = normalizeOrderStatus(status || 'pending');
  const next = {
    ordered_qty: ordered,
    procured_qty: toNonNegativeInt(existingLine.procured_qty),
    received_qty: toNonNegativeInt(existingLine.received_qty),
    reserved_qty: toNonNegativeInt(existingLine.reserved_qty),
    shipped_qty: toNonNegativeInt(existingLine.shipped_qty),
    cancelled_qty: toNonNegativeInt(existingLine.cancelled_qty),
  };

  if (['void', 'rejected', 'cancelled'].includes(normalizedStatus)) {
    next.cancelled_qty = ordered;
    next.reserved_qty = 0;
  } else {
    next.cancelled_qty = 0;
  }

  if (normalizedStatus === 'fulfilled') {
    const remaining = Math.max(ordered - next.cancelled_qty, 0);
    next.shipped_qty = Math.max(next.shipped_qty, remaining);
    next.reserved_qty = 0;
  }

  next.display_status = projectOrderLineStatus(next);
  return next;
}

export async function buildCompatibilityLineProgressStatement(
  db,
  orderId,
  status,
  orderedQty,
  timestamp,
  prefetchedStates = null
) {
  const existingLine = await getOrderLineState(db, orderId, prefetchedStates);

  if (!existingLine?.id || Number(existingLine.line_count ?? 1) !== 1) {
    return db.prepare('SELECT 1').bind();
  }

  const next = deriveCompatibilityLineState(status, orderedQty, existingLine || {});

  return db
    .prepare(
      `UPDATE order_lines
         SET ordered_qty = ?,
             procured_qty = ?,
             received_qty = ?,
             reserved_qty = ?,
             shipped_qty = ?,
             cancelled_qty = ?,
             display_status = ?,
             updated_at = ?
         WHERE id = ?
           AND order_id = ?
           AND COALESCE(shipped_qty, 0) = ?
           AND COALESCE(reserved_qty, 0) = ?
           AND COALESCE(received_qty, 0) = ?`
    )
    .bind(
      next.ordered_qty,
      next.procured_qty,
      next.received_qty,
      next.reserved_qty,
      next.shipped_qty,
      next.cancelled_qty,
      next.display_status,
      timestamp,
      existingLine.id,
      orderId,
      toNonNegativeInt(existingLine.shipped_qty),
      toNonNegativeInt(existingLine.reserved_qty),
      toNonNegativeInt(existingLine.received_qty)
    );
}

/**
 * 构建订单进入终态时的全量活跃 order_line_allocations 单句释放语句。
 */
export function buildOrderAllocationsTerminalReleaseStatement(db, orderId, timestamp) {
  return db
    .prepare(
      `UPDATE order_line_allocations
       SET released_qty = COALESCE(allocated_qty, 0),
           released_at = ?,
           status = 'released',
           updated_at = ?
       WHERE status = 'active'
         AND EXISTS (
           SELECT 1 FROM order_lines ol
           WHERE ol.id = order_line_allocations.order_line_id
             AND ol.order_id = ?
         )`
    )
    .bind(timestamp, timestamp, orderId);
}

/**
 * ORD-01 & ORD-04：统一构建单行与多行订单的状态同步语句组（全部落在单 batch 内）：
 * - void / rejected：全行原子置 cancelled_qty = ordered_qty, reserved_qty = 0, display_status = 'cancelled'，
 *   并同步释放全部活跃 order_line_allocations；
 * - fulfilled：同步释放全部活跃 order_line_allocations 并清零全行 reserved_qty；
 * - 从 void/rejected 恢复至非取消态：全行清零 cancelled_qty 并按各行真实履约计数重算 display_status；
 * - 其他状态：单行订单按行乐观锁更新兼容进度（不伪造 received_qty，不把 undefined 数量归 1）。
 */
export async function buildCompatibilityLineProgressStatements(
  db,
  orderId,
  status,
  orderedQty,
  timestamp,
  prefetchedStates = null
) {
  const normalizedStatus = normalizeOrderStatus(status);
  const existingLine = await getOrderLineState(db, orderId, prefetchedStates);
  const lineCount = toNonNegativeInt(existingLine?.line_count);

  // 1. 取消类终态（void / rejected）：单行与多行统一全行作废并释放残留 allocation
  if (normalizedStatus === 'void' || normalizedStatus === 'rejected') {
    if (lineCount === 0) {
      return [
        db
          .prepare(
            `UPDATE order_lines
             SET cancelled_qty = ordered_qty,
                 reserved_qty = 0,
                 display_status = 'cancelled',
                 updated_at = ?
             WHERE order_id = ?
               AND COALESCE(shipped_qty, 0) = 0`
          )
          .bind(timestamp, orderId),
        buildOrderAllocationsTerminalReleaseStatement(db, orderId, timestamp),
      ];
    }
    return [
      db
        .prepare(
          `UPDATE order_lines
           SET cancelled_qty = ordered_qty,
               reserved_qty = 0,
               display_status = 'cancelled',
               updated_at = ?
           WHERE order_id = ?
             AND COALESCE(shipped_qty, 0) = 0`
        )
        .bind(timestamp, orderId),
      buildChangesAssertionStatement(db, lineCount),
      buildOrderAllocationsTerminalReleaseStatement(db, orderId, timestamp),
    ];
  }

  // 2. 完成终态（fulfilled）：全行释放残留 allocation 并清零 reserved_qty
  if (normalizedStatus === 'fulfilled') {
    const releaseAllocStmt = buildOrderAllocationsTerminalReleaseStatement(db, orderId, timestamp);
    if (existingLine?.id && lineCount === 1) {
      const updateStatement = await buildCompatibilityLineProgressStatement(
        db,
        orderId,
        normalizedStatus,
        orderedQty,
        timestamp,
        prefetchedStates
      );
      return [updateStatement, buildPreviousWriteAssertionStatement(db), releaseAllocStmt];
    }
    return [
      db
        .prepare(
          `UPDATE order_lines
           SET reserved_qty = 0,
               updated_at = ?
           WHERE order_id = ?
             AND COALESCE(reserved_qty, 0) > 0`
        )
        .bind(timestamp, orderId),
      releaseAllocStmt,
    ];
  }

  // 3. 多行订单常规流转与取消态恢复：
  //    P0-1：绝不可返回空数组无守卫放行！附加多行聚合进度 CAS 断言（行数 + shipped/reserved/cancelled 总量），
  //    防止并发 shipLine/unshipLine 与多行状态强退竞态导致跨单盗扣预留。
  if (lineCount > 1) {
    const multiLineProgressGuard = buildBooleanAssertionStatement(
      db,
      `(SELECT COUNT(*) FROM order_lines WHERE order_id = ?) = ?
       AND COALESCE((SELECT SUM(shipped_qty) FROM order_lines WHERE order_id = ?), 0) = ?
       AND COALESCE((SELECT SUM(reserved_qty) FROM order_lines WHERE order_id = ?), 0) = ?
       AND COALESCE((SELECT SUM(cancelled_qty) FROM order_lines WHERE order_id = ?), 0) = ?`,
      [
        orderId,
        lineCount,
        orderId,
        toNonNegativeInt(existingLine?.total_shipped_qty),
        orderId,
        toNonNegativeInt(existingLine?.total_reserved_qty),
        orderId,
        toNonNegativeInt(existingLine?.total_cancelled_qty),
      ]
    );
    if (toNonNegativeInt(existingLine?.total_cancelled_qty) > 0) {
      return [
        multiLineProgressGuard,
        db
          .prepare(
            `UPDATE order_lines
             SET cancelled_qty = 0,
                 display_status = CASE
                   WHEN ordered_qty > 0 AND shipped_qty >= ordered_qty THEN 'completed'
                   WHEN shipped_qty > 0 THEN 'partially_shipped'
                   WHEN ordered_qty > 0 AND received_qty >= ordered_qty THEN 'ready'
                   WHEN received_qty > 0 THEN 'partially_received'
                   WHEN ordered_qty > 0 AND procured_qty >= ordered_qty THEN 'fully_procured'
                   WHEN procured_qty > 0 THEN 'partially_procured'
                   ELSE 'unprocured'
                 END,
                 updated_at = ?
             WHERE order_id = ?
               AND COALESCE(cancelled_qty, 0) > 0`
          )
          .bind(timestamp, orderId),
      ];
    }
    return [multiLineProgressGuard];
  }

  // 4. 单行订单常规流转（不伪造 received_qty，不覆写缺省 ordered_qty）
  if (!existingLine?.id) {
    return [];
  }

  const updateStatement = await buildCompatibilityLineProgressStatement(
    db,
    orderId,
    normalizedStatus,
    orderedQty,
    timestamp,
    prefetchedStates
  );
  return [updateStatement, buildPreviousWriteAssertionStatement(db)];
}

export function buildInitialOrderLineProgress(status, orderedQty) {
  const normalizedStatus = normalizeOrderStatus(status || 'pending');
  const quantity = normalizeQuantity(orderedQty);
  const progress = {
    procured_qty: 0,
    received_qty: 0,
    reserved_qty: 0,
    shipped_qty: 0,
    cancelled_qty: 0,
    display_status: 'unprocured',
  };

  if (['void', 'rejected', 'cancelled'].includes(normalizedStatus)) {
    progress.cancelled_qty = quantity;
    progress.display_status = 'cancelled';
    return progress;
  }

  if (normalizedStatus === 'fulfilled') {
    progress.shipped_qty = quantity;
    progress.display_status = 'completed';
    return progress;
  }

  // ORD-01：禁止在 production / shipping / arrived 态凭空伪造 procured_qty / received_qty / ready；
  // 采购与收货进度必须由采购单与收货履约服务真实推进。
  return progress;
}

export function buildOrderLineInsertStatement(db, { orderId, line, status, mainImageId, timestamp }) {
  const snapshotSpecs = buildSnapshotSpecs(line.data);
  const snapshotSpecsJson = snapshotSpecs ? JSON.stringify(snapshotSpecs) : null;
  const orderedQty = normalizeQuantity(line.quantity);
  const lineProgress = buildInitialOrderLineProgress(status, orderedQty);
  const orderLineId = line.id || generateId();

  return db
    .prepare(
      `
        INSERT INTO order_lines (
            id,
            order_id,
            product_id,
            variant_id,
            unit_price,
            snapshot_name,
            snapshot_sku,
            snapshot_specs,
            snapshot_image,
            ordered_qty,
            procured_qty,
            received_qty,
            reserved_qty,
            shipped_qty,
            cancelled_qty,
            display_status,
            created_at,
            updated_at
        )
        VALUES (?, ?, ?, ?, COALESCE(?, (SELECT price FROM product_variants WHERE id = ?)), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
    )
    .bind(
      orderLineId,
      orderId,
      line.productId,
      line.variantId || null,
      normalizeUnitPrice(line.unitPrice) ?? null,
      line.variantId || null,
      line.data.name || '',
      line.data.sku || null,
      snapshotSpecsJson,
      line.mainImageId || mainImageId || null,
      orderedQty,
      lineProgress.procured_qty,
      lineProgress.received_qty,
      lineProgress.reserved_qty,
      lineProgress.shipped_qty,
      lineProgress.cancelled_qty,
      lineProgress.display_status,
      timestamp,
      timestamp
    );
}
