/**
 * 库存写入语句构建（共享，B1 单一原子事件引擎）
 * ============================================
 *
 * 所有 product_variants.stock_quantity、inventory_balances、order_line_reservations、
 * inventory_ledger 与 inventory_events 的核心写入必须经由此模块构建，保证：
 *
 * 1. 拒绝钳制：不再使用 MAX(0, …) 静默吞掉 on_hand 负值——负库存是异常，必须让
 *    整个 batch 失败并回滚，否则 inventory_ledger 与余额会永久背离、无法对账；
 * 2. 数据库层兜底：inventory_balances 的 CHECK(on_hand>=0 AND reserved>=0)（migration 0099）
 *    与 order_line_reservations 的 CHECK(held_qty>=0)（migration 0129）使任何越限写入直接失败；
 * 3. 全局物理硬分配下界不变量（P1-3）：
 *    所有非发货类 on_hand 扣减统一追加同 batch SQL 断言
 *    `on_hand >= SUM(active order_line_allocations)`，杜绝扣穿其他订单已硬锁定的物理库存；
 * 4. 订单行粒度预留台账 + 成对事件溯源（P0-1）：
 *    - 任何业务服务禁止直接拼写 inventory_balances.reserved；
 *    - 订单进入/调整/释放预留统一经由 buildUnifiedReservationEventStatements 维护
 *      order_line_reservations + inventory_balances.reserved + reservation_hold/release 事件；
 *    - 发货/撤发统一经由 buildUnifiedFulfillmentShipStatements / buildUnifiedFulfillmentUnshipStatements
 *      在同一 D1 batch 内成对写入物理事件（order_shipment/order_unshipment）与本行受限预留事件
 *      （reservation_release/reservation_hold，扣减上限严格绑定本行 order_line_reservations.held_qty），
 *      使 InventoryProjectionService 事件重放与 inventory_balances 严格确定性对齐。
 *
 * 失败语义：越限写入抛出 SQLite 约束错误 → 调用方通过
 * normalizeInventoryWriteError / runGuardedBatch 映射为 ConflictError。
 */
import { generateId } from '../../api/utils/id.js';
import { ConflictError } from '../../lib/hono/errors.js';
import {
  buildBooleanAssertionStatement,
  buildChangesAssertionStatement,
  buildPreviousWriteAssertionStatement,
} from '../../lib/db/assertions.js';
import { isCheckConstraintError, isPreviousWriteAssertionError } from '../../lib/db/errors.js';

export { buildBooleanAssertionStatement, buildChangesAssertionStatement, buildPreviousWriteAssertionStatement };

/**
 * 仅匹配库存余额/行预留台账约束（inventory_balances / order_line_reservations CHECK）
 * 或 changes() 断言失败（malformed json）。
 * 严禁吞噬其他表（如 inventory_events.event_type）的 CHECK 约束错误。
 */
export function isInventoryConstraintError(error) {
  if (isPreviousWriteAssertionError(error)) {
    return true;
  }
  if (!isCheckConstraintError(error)) {
    return false;
  }
  const lower = String(error?.message || error).toLowerCase();
  return (
    lower.includes('inventory_balances') ||
    lower.includes('order_line_reservations') ||
    lower.includes('on_hand') ||
    lower.includes('reserved') ||
    lower.includes('held_qty')
  );
}

/**
 * 将 batch 执行错误规范化：库存越限 → 409 冲突，保留其余错误语义。
 * 与 runGuardedBatch 的 changes() 断言（"malformed json"）互补。
 */
export function normalizeInventoryWriteError(error, conflictMessage) {
  if (isInventoryConstraintError(error)) {
    return new ConflictError(
      conflictMessage || '库存余额越限（库存不足、超预留或低于硬分配下界），操作已回滚'
    );
  }
  return error;
}

/**
 * 构建变体初始库存余额幂等初始化语句（强制 MAX(0, initialStock)）。
 * 仅在 inventory_balances 尚无该变体行时插入，绝不覆写既有在手/预留余额。
 *
 * @param {D1Database} db
 * @param {{ variantId: string, initialStock?: number, timestamp?: number }} options
 * @returns {D1PreparedStatement}
 */
export function buildInitialBalanceStatement(
  db,
  { variantId, initialStock = 0, timestamp = Date.now() }
) {
  if (!variantId) {
    throw new Error('buildInitialBalanceStatement requires a non-empty variantId');
  }
  const numericStock = Number(initialStock);
  const safeInitialStock = Number.isFinite(numericStock)
    ? Math.max(0, Math.trunc(numericStock))
    : 0;
  return db
    .prepare(
      `INSERT OR IGNORE INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
       VALUES (?, MAX(?, 0), 0, MAX(?, 0), ?)`
    )
    .bind(variantId, safeInitialStock, safeInitialStock, timestamp);
}

/**
 * 若 inventory_balances 尚缺该变体行，以 product_variants.stock_quantity 为基线幂等初始化账本行。
 *
 * @param {D1Database} db
 * @param {string} variantId
 * @param {number} [timestamp]
 * @returns {D1PreparedStatement}
 */
export function buildEnsureBalanceRowFromVariantStatement(db, variantId, timestamp = Date.now()) {
  if (!variantId) {
    throw new Error('buildEnsureBalanceRowFromVariantStatement requires a non-empty variantId');
  }
  return db
    .prepare(
      `INSERT OR IGNORE INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
       SELECT id, MAX(COALESCE(stock_quantity, 0), 0), 0, MAX(COALESCE(stock_quantity, 0), 0), ?
       FROM product_variants
       WHERE id = ?`
    )
    .bind(timestamp, variantId);
}

/**
 * P1-3 全局物理硬分配下界断言（同 batch SQL 守卫）：
 * 断言扣减后的物理在手库存 `on_hand` 严格 >= 该变体全部活跃 `order_line_allocations` 之和。
 * 任一非发货类扣减（退货冲正、采购收货冲销、盘亏调整、手工扣减）违背此下界时即刻触发
 * malformed json 回滚整批并返回 409。
 *
 * @param {D1Database} db
 * @param {{
 *   variantId: string,
 *   deductQty?: number,
 *   excludeOrderLineId?: string|null,
 *   afterBalanceUpdated?: boolean,
 * }} options
 * @returns {D1PreparedStatement}
 */
export function buildHardAllocationLowerBoundAssertionStatement(
  db,
  {
    variantId,
    deductQty = 0,
    excludeOrderLineId = null,
    afterBalanceUpdated = false,
  }
) {
  if (!variantId) {
    throw new Error('buildHardAllocationLowerBoundAssertionStatement requires a non-empty variantId');
  }
  const safeDeduct = Math.max(0, Math.trunc(Number(deductQty) || 0));
  const excludeClause = excludeOrderLineId ? ' AND order_line_id != ?' : '';
  const allocSubquery = `COALESCE((SELECT SUM(allocated_qty - released_qty) FROM order_line_allocations WHERE variant_id = ?${excludeClause} AND status = 'active'), 0)`;

  if (afterBalanceUpdated) {
    const params = excludeOrderLineId
      ? [variantId, variantId, excludeOrderLineId]
      : [variantId, variantId];
    return buildBooleanAssertionStatement(
      db,
      `COALESCE((SELECT on_hand FROM inventory_balances WHERE variant_id = ?), 0) >= ${allocSubquery}`,
      params
    );
  }

  const params = excludeOrderLineId
    ? [variantId, variantId, safeDeduct, variantId, excludeOrderLineId]
    : [variantId, variantId, safeDeduct, variantId];
  return buildBooleanAssertionStatement(
    db,
    `(COALESCE((SELECT on_hand FROM inventory_balances WHERE variant_id = ?), COALESCE((SELECT MAX(COALESCE(stock_quantity, 0), 0) FROM product_variants WHERE id = ?), 0)) - ?) >= ${allocSubquery}`,
    params
  );
}

/**
 * 构建 product_variants.stock_quantity 相对增量语句。
 *
 * 同时兼容对象调用 `(db, { variantId, quantityDelta, timestamp })` 与位置参数调用
 * `(db, variantId, quantityDelta, timestamp)`。
 * 正增量与负增量均返回 `guarded: true`。
 *
 * @returns {{statement: D1PreparedStatement, guarded: boolean}}
 */
export function buildVariantStockDeltaStatement(db, arg2, quantityDeltaArg, timestampArg) {
  const { variantId, quantityDelta, timestamp } =
    arg2 && typeof arg2 === 'object'
      ? arg2
      : { variantId: arg2, quantityDelta: quantityDeltaArg, timestamp: timestampArg };

  if (quantityDelta >= 0) {
    return {
      guarded: true,
      statement: db
        .prepare(
          `UPDATE product_variants
           SET stock_quantity = COALESCE(stock_quantity, 0) + ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(quantityDelta, timestamp, variantId),
    };
  }
  return {
    guarded: true,
    statement: db
      .prepare(
        `UPDATE product_variants
         SET stock_quantity = COALESCE(stock_quantity, 0) + ?, updated_at = ?
         WHERE id = ? AND COALESCE(stock_quantity, 0) + ? >= 0`
      )
      .bind(quantityDelta, timestamp, variantId, quantityDelta),
  };
}

/**
 * 构建履约发货原子扣减语句对（UPDATE inventory_balances + changes() = 1 断言）。
 *
 * 在单条 SQL 内同步扣减 on_hand 与消费本单行已持有 reserved，并下沉并发防超发守卫：
 * - 强制 `COALESCE(on_hand, 0) >= shipQty`；
 * - 当存在超出本单行预留份额的非预留发货量 `unreservedDelta = shipQty - consumeReservedQty > 0`
 *   时，强制 `(COALESCE(on_hand, 0) - COALESCE(reserved, 0)) >= unreservedDelta`，
 *   杜绝并发发货盗用其他已确认订单的预留库存；
 * - 当 `unreservedDelta = 0`（纯消费本单行既有预留）时，允许在 backorder 场景（reserved > on_hand）
 *   下正常按现有实物 on_hand 发货，避免死锁。
 *
 * @param {D1Database} db
 * @param {{ variantId: string, shipQty: number, consumeReservedQty?: number, timestamp?: number }} options
 * @returns {D1PreparedStatement[]}
 */
export function buildAtomicFulfillmentShipBalanceStatement(
  db,
  { variantId, shipQty, consumeReservedQty = 0, timestamp = Date.now() }
) {
  if (!variantId) {
    throw new Error('buildAtomicFulfillmentShipBalanceStatement requires a non-empty variantId');
  }
  const safeShipQty = Math.trunc(Number(shipQty));
  const safeConsumeReservedQty = Math.trunc(Number(consumeReservedQty));
  if (!Number.isFinite(safeShipQty) || safeShipQty <= 0) {
    throw new Error('buildAtomicFulfillmentShipBalanceStatement requires a positive shipQty');
  }
  if (!Number.isFinite(safeConsumeReservedQty) || safeConsumeReservedQty < 0) {
    throw new Error(
      'buildAtomicFulfillmentShipBalanceStatement requires a non-negative consumeReservedQty'
    );
  }
  if (safeConsumeReservedQty > safeShipQty) {
    throw new Error(
      'buildAtomicFulfillmentShipBalanceStatement requires consumeReservedQty <= shipQty'
    );
  }

  const unreservedDelta = Math.max(safeShipQty - safeConsumeReservedQty, 0);

  const updateStmt = db
    .prepare(
      `UPDATE inventory_balances
       SET on_hand = COALESCE(on_hand, 0) - ?,
           reserved = MAX(COALESCE(reserved, 0) - ?, 0),
           available = MAX(
             (COALESCE(on_hand, 0) - ?) - MAX(COALESCE(reserved, 0) - ?, 0),
             0
           ),
           updated_at = ?
       WHERE variant_id = ?
         AND COALESCE(on_hand, 0) >= ?
         AND (? = 0 OR (COALESCE(on_hand, 0) - COALESCE(reserved, 0)) >= ?)`
    )
    .bind(
      safeShipQty,
      safeConsumeReservedQty,
      safeShipQty,
      safeConsumeReservedQty,
      timestamp,
      variantId,
      safeShipQty,
      unreservedDelta,
      unreservedDelta
    );

  return [updateStmt, buildPreviousWriteAssertionStatement(db)];
}

/**
 * 构建 inventory_balances.reserved 单条净差额 UPSERT 语句。
 */
export function buildBalanceReservedNetDeltaStatement(
  db,
  { variantId, reservedDelta, timestamp = Date.now() }
) {
  if (!variantId) {
    throw new Error('buildBalanceReservedNetDeltaStatement requires a non-empty variantId');
  }
  const safeReservedDelta = Math.trunc(Number(reservedDelta));
  if (!Number.isFinite(safeReservedDelta)) {
    throw new Error('buildBalanceReservedNetDeltaStatement requires a finite reservedDelta');
  }

  return db
    .prepare(
      `INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
       VALUES (
         ?,
         COALESCE((SELECT MAX(COALESCE(pv.stock_quantity, 0), 0) FROM product_variants pv WHERE pv.id = ?), 0),
         MAX(0 + ?, 0),
         MAX(
           COALESCE((SELECT MAX(COALESCE(pv.stock_quantity, 0), 0) FROM product_variants pv WHERE pv.id = ?), 0) - MAX(0 + ?, 0),
           0
         ),
         ?
       )
       ON CONFLICT(variant_id) DO UPDATE SET
         reserved = MAX(COALESCE(inventory_balances.reserved, 0) + ?, 0),
         available = MAX(
           COALESCE(inventory_balances.on_hand, 0) - MAX(COALESCE(inventory_balances.reserved, 0) + ?, 0),
           0
         ),
         updated_at = excluded.updated_at`
    )
    .bind(
      variantId,
      variantId,
      safeReservedDelta,
      variantId,
      safeReservedDelta,
      timestamp,
      safeReservedDelta,
      safeReservedDelta
    );
}

/**
 * 构建 inventory_balances 相对增量 UPSERT。
 */
export function buildBalanceDeltaUpsertStatement(db, {
  variantId,
  onHandDelta,
  reservedDelta,
  timestamp,
  variantStockAlreadyApplied = false,
}) {
  const insertOnHandOffset = variantStockAlreadyApplied ? 0 : onHandDelta;
  return db
    .prepare(
      `INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
       VALUES (
         ?,
         COALESCE((SELECT COALESCE(pv.stock_quantity, 0) FROM product_variants pv WHERE pv.id = ?), 0) + ?,
         ?,
         MAX(
           (COALESCE((SELECT COALESCE(pv.stock_quantity, 0) FROM product_variants pv WHERE pv.id = ?), 0) + ?) - ?,
           0
         ),
         ?
       )
       ON CONFLICT(variant_id) DO UPDATE SET
         on_hand = COALESCE(inventory_balances.on_hand, 0) + ?,
         reserved = COALESCE(inventory_balances.reserved, 0) + ?,
         available = MAX((COALESCE(inventory_balances.on_hand, 0) + ?) - (COALESCE(inventory_balances.reserved, 0) + ?), 0),
         updated_at = excluded.updated_at`
    )
    .bind(
      variantId,
      variantId,
      insertOnHandOffset,
      reservedDelta,
      variantId,
      insertOnHandOffset,
      reservedDelta,
      timestamp,
      onHandDelta,
      reservedDelta,
      onHandDelta,
      reservedDelta
    );
}

/**
 * 需求预留钳位释放 UPSERT（仅负 reservedDelta）。
 */
export function buildBalanceReservedClampedReleaseStatement(db, {
  variantId,
  reservedDelta,
  timestamp,
}) {
  if (reservedDelta >= 0) {
    throw new Error('buildBalanceReservedClampedReleaseStatement requires a negative reservedDelta');
  }
  return db
    .prepare(
      `INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
       VALUES (
         ?,
         COALESCE((SELECT MAX(COALESCE(pv.stock_quantity, 0), 0) FROM product_variants pv WHERE pv.id = ?), 0),
         MAX(0 + ?, 0),
         MAX(
           COALESCE((SELECT MAX(COALESCE(pv.stock_quantity, 0), 0) FROM product_variants pv WHERE pv.id = ?), 0) - MAX(0 + ?, 0),
           0
         ),
         ?
       )
       ON CONFLICT(variant_id) DO UPDATE SET
         reserved = MAX(COALESCE(inventory_balances.reserved, 0) + ?, 0),
         available = MAX(COALESCE(inventory_balances.on_hand, 0) - MAX(COALESCE(inventory_balances.reserved, 0) + ?, 0), 0),
         updated_at = excluded.updated_at`
    )
    .bind(
      variantId,
      variantId,
      reservedDelta,
      variantId,
      reservedDelta,
      timestamp,
      reservedDelta,
      reservedDelta
    );
}

/**
 * 统一成对构建 inventory_ledger 与 inventory_events 写入语句（单一事件源真源）。
 */
export function buildInventoryEventAndLedgerStatements(
  db,
  {
    variantId,
    orderLineId = null,
    purchaseReceiptId = null,
    eventType,
    quantityDelta,
    referenceType = 'order',
    referenceId = null,
    metadata = {},
    timestamp = Date.now(),
    uuidFn = generateId,
  }
) {
  const effectiveSourceId = referenceId || variantId;
  const serializedMetadata =
    typeof metadata === 'string' ? metadata : JSON.stringify(metadata || {});
  const ledgerId = uuidFn();
  const eventId = uuidFn();

  return {
    ledgerId,
    eventId,
    statements: [
      db
        .prepare(
          `INSERT INTO inventory_ledger (
             id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          ledgerId,
          variantId,
          eventType,
          quantityDelta,
          referenceType,
          effectiveSourceId,
          timestamp,
          serializedMetadata,
          timestamp
        ),
      db
        .prepare(
          `INSERT INTO inventory_events (
             id, variant_id, order_line_id, purchase_receipt_id, event_type, quantity_delta,
             source_type, source_id, metadata, occurred_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          eventId,
          variantId,
          orderLineId || null,
          purchaseReceiptId || null,
          eventType,
          quantityDelta,
          referenceType,
          effectiveSourceId,
          serializedMetadata,
          timestamp,
          timestamp
        ),
    ],
  };
}

/**
 * P0-1 订单行粒度预留台账（order_line_reservations）原子变更语句构建器：
 * - 正增量：支持新建或按 (held_qty, version) CAS 累加；
 * - 负增量：严格限定在本行 held_qty >= releaseQty（可选附带 held_qty & version CAS），
 *   绝不允许单行超额扣减盗用他单预留；
 * - 均附带 changes() = 1 断言，并发竞态直接触发整批 409 回滚。
 */
export function buildOrderLineReservationDeltaStatements(
  db,
  {
    orderLineId,
    orderId,
    variantId,
    reservedDelta,
    expectedHeldQty = null,
    expectedVersion = null,
    timestamp = Date.now(),
  }
) {
  if (!orderLineId || !orderId || !variantId) {
    return [];
  }
  const safeDelta = Math.trunc(Number(reservedDelta) || 0);
  if (!Number.isFinite(safeDelta) || safeDelta === 0) {
    return [];
  }

  if (safeDelta > 0) {
    if (expectedVersion !== null && expectedVersion !== undefined && expectedHeldQty !== null && expectedHeldQty !== undefined) {
      return [
        db
          .prepare(
            `UPDATE order_line_reservations
             SET variant_id = ?,
                 held_qty = held_qty + ?,
                 version = version + 1,
                 updated_at = ?
             WHERE order_line_id = ?
               AND order_id = ?
               AND held_qty = ?
               AND version = ?`
          )
          .bind(
            variantId,
            safeDelta,
            timestamp,
            orderLineId,
            orderId,
            Math.max(0, Math.trunc(Number(expectedHeldQty))),
            Math.max(0, Math.trunc(Number(expectedVersion)))
          ),
        buildPreviousWriteAssertionStatement(db),
      ];
    }

    if (expectedHeldQty !== null && expectedHeldQty !== undefined) {
      const safeExpectedHeld = Math.max(0, Math.trunc(Number(expectedHeldQty)));
      return [
        db
          .prepare(
            `INSERT INTO order_line_reservations (
               order_line_id, order_id, variant_id, held_qty, version, updated_at
             )
             VALUES (?, ?, ?, ?, 1, ?)
             ON CONFLICT(order_line_id) DO UPDATE SET
               order_id = excluded.order_id,
               variant_id = excluded.variant_id,
               held_qty = order_line_reservations.held_qty + excluded.held_qty,
               version = order_line_reservations.version + 1,
               updated_at = excluded.updated_at
             WHERE order_line_reservations.held_qty = ?`
          )
          .bind(orderLineId, orderId, variantId, safeDelta, timestamp, safeExpectedHeld),
        buildPreviousWriteAssertionStatement(db),
      ];
    }

    return [
      db
        .prepare(
          `INSERT INTO order_line_reservations (
             order_line_id, order_id, variant_id, held_qty, version, updated_at
           )
           VALUES (?, ?, ?, ?, 1, ?)
           ON CONFLICT(order_line_id) DO UPDATE SET
             order_id = excluded.order_id,
             variant_id = excluded.variant_id,
             held_qty = order_line_reservations.held_qty + excluded.held_qty,
             version = order_line_reservations.version + 1,
             updated_at = excluded.updated_at`
        )
        .bind(orderLineId, orderId, variantId, safeDelta, timestamp),
    ];
  }

  // 负增量（释放/发货消费）：扣减上限严格绑定本行 held_qty
  const releaseQty = Math.abs(safeDelta);
  if (expectedVersion !== null && expectedVersion !== undefined && expectedHeldQty !== null && expectedHeldQty !== undefined) {
    return [
      db
        .prepare(
          `UPDATE order_line_reservations
           SET held_qty = held_qty - ?,
               version = version + 1,
               updated_at = ?
           WHERE order_line_id = ?
             AND order_id = ?
             AND variant_id = ?
             AND held_qty = ?
             AND version = ?
             AND held_qty >= ?`
        )
        .bind(
          releaseQty,
          timestamp,
          orderLineId,
          orderId,
          variantId,
          Math.max(0, Math.trunc(Number(expectedHeldQty))),
          Math.max(0, Math.trunc(Number(expectedVersion))),
          releaseQty
        ),
      buildPreviousWriteAssertionStatement(db),
    ];
  }

  return [
    db
      .prepare(
        `UPDATE order_line_reservations
         SET held_qty = held_qty - ?,
             version = version + 1,
             updated_at = ?
         WHERE order_line_id = ?
           AND order_id = ?
           AND variant_id = ?
           AND held_qty >= ?`
      )
      .bind(releaseQty, timestamp, orderLineId, orderId, variantId, releaseQty),
    buildPreviousWriteAssertionStatement(db),
  ];
}

/**
 * 断言订单在 order_line_reservations 中不再持有任何活跃预留份额（防多行并发撤发残留）。
 */
export function buildOrderReservationClearedAssertionStatement(db, orderId) {
  return buildBooleanAssertionStatement(
    db,
    'NOT EXISTS (SELECT 1 FROM order_line_reservations WHERE order_id = ? AND held_qty > 0)',
    [orderId]
  );
}

/**
 * P0-1 B1 单一原子预留事件原语：
 * 同 batch 维护 order_line_reservations + inventory_balances.reserved +
 * inventory_ledger + inventory_events（reservation_hold / reservation_release）。
 */
export function buildUnifiedReservationEventStatements(
  db,
  {
    orderId = null,
    orderLineId = null,
    variantId,
    reservedDelta,
    expectedHeldQty = null,
    expectedVersion = null,
    updateLineReservation = true,
    clampedBalanceRelease = false,
    fromStatus = null,
    toStatus = null,
    reason = null,
    metadata = null,
    timestamp = Date.now(),
    uuidFn = generateId,
  }
) {
  if (!variantId) return [];
  const safeDelta = Math.trunc(Number(reservedDelta) || 0);
  if (!Number.isFinite(safeDelta) || safeDelta === 0) return [];

  const eventType = safeDelta > 0 ? 'reservation_hold' : 'reservation_release';
  const sourceId = orderId || variantId;
  const eventMetadata =
    metadata && typeof metadata === 'object'
      ? metadata
      : {
          fromStatus: fromStatus || null,
          toStatus: toStatus || null,
          ...(reason ? { reason } : {}),
        };

  const lineReservationStatements =
    updateLineReservation && orderLineId && orderId
      ? buildOrderLineReservationDeltaStatements(db, {
          orderLineId,
          orderId,
          variantId,
          reservedDelta: safeDelta,
          expectedHeldQty,
          expectedVersion,
          timestamp,
        })
      : [];

  const balanceStatement =
    clampedBalanceRelease && safeDelta < 0
      ? buildBalanceReservedClampedReleaseStatement(db, {
          variantId,
          reservedDelta: safeDelta,
          timestamp,
        })
      : buildBalanceReservedNetDeltaStatement(db, {
          variantId,
          reservedDelta: safeDelta,
          timestamp,
        });

  const { statements: auditStatements } = buildInventoryEventAndLedgerStatements(db, {
    variantId,
    orderLineId,
    eventType,
    quantityDelta: safeDelta,
    referenceType: 'order',
    referenceId: sourceId,
    metadata: eventMetadata,
    timestamp,
    uuidFn,
  });

  return [...lineReservationStatements, balanceStatement, ...auditStatements];
}

/**
 * P0-1 B1 单一原子履约发货引擎：
 * 在同一 D1 batch 内成对写入：
 * 1. 幂等初始化 inventory_balances 基线行；
 * 2. 扣减 product_variants.stock_quantity + changes()=1；
 * 3. 若消费本行预留（consumeReservedQty > 0），按本行 held_qty & version CAS 扣减 order_line_reservations；
 * 4. 原子更新 inventory_balances（on_hand -= shipQty, reserved -= consumeReservedQty）；
 * 5. 成对写入物理事件 order_shipment(-shipQty) 与预留释放事件 reservation_release(-consumeReservedQty)，
 *    使 InventoryProjectionService 重放与 inventory_balances 100% 确定性一致。
 */
export function buildUnifiedFulfillmentShipStatements(
  db,
  {
    orderId,
    orderLineId,
    variantId,
    shipQty,
    consumeReservedQty = 0,
    expectedLineHeldQty = null,
    expectedLineResVersion = null,
    metadata = {},
    timestamp = Date.now(),
    uuidFn = generateId,
  }
) {
  const safeShipQty = Math.trunc(Number(shipQty));
  const safeConsumeReservedQty = Math.trunc(Number(consumeReservedQty) || 0);
  if (!Number.isFinite(safeShipQty) || safeShipQty <= 0) {
    throw new Error('buildUnifiedFulfillmentShipStatements requires positive shipQty');
  }
  if (
    !Number.isFinite(safeConsumeReservedQty) ||
    safeConsumeReservedQty < 0 ||
    safeConsumeReservedQty > safeShipQty
  ) {
    throw new Error('buildUnifiedFulfillmentShipStatements requires 0 <= consumeReservedQty <= shipQty');
  }

  const stockDelta = buildVariantStockDeltaStatement(db, {
    variantId,
    quantityDelta: -safeShipQty,
    timestamp,
  });

  const lineReservationStatements =
    safeConsumeReservedQty > 0 && orderLineId && orderId
      ? buildOrderLineReservationDeltaStatements(db, {
          orderLineId,
          orderId,
          variantId,
          reservedDelta: -safeConsumeReservedQty,
          expectedHeldQty: expectedLineHeldQty,
          expectedVersion: expectedLineResVersion,
          timestamp,
        })
      : [];

  const balanceStatements = buildAtomicFulfillmentShipBalanceStatement(db, {
    variantId,
    shipQty: safeShipQty,
    consumeReservedQty: safeConsumeReservedQty,
    timestamp,
  });

  const shipmentAudit = buildInventoryEventAndLedgerStatements(db, {
    variantId,
    orderLineId,
    eventType: 'order_shipment',
    quantityDelta: -safeShipQty,
    referenceType: 'order',
    referenceId: orderId,
    metadata: {
      ...metadata,
      action: 'ship',
      consumeReservedQty: safeConsumeReservedQty,
    },
    timestamp,
    uuidFn,
  });

  const reservationReleaseAudit =
    safeConsumeReservedQty > 0
      ? buildInventoryEventAndLedgerStatements(db, {
          variantId,
          orderLineId,
          eventType: 'reservation_release',
          quantityDelta: -safeConsumeReservedQty,
          referenceType: 'order',
          referenceId: orderId,
          metadata: {
            ...metadata,
            action: 'ship',
            reason: 'shipment_consumed',
          },
          timestamp,
          uuidFn,
        }).statements
      : [];

  return [
    buildEnsureBalanceRowFromVariantStatement(db, variantId, timestamp),
    stockDelta.statement,
    buildPreviousWriteAssertionStatement(db),
    ...lineReservationStatements,
    ...balanceStatements,
    ...shipmentAudit.statements,
    ...reservationReleaseAudit,
  ];
}

/**
 * P0-1 B1 单一原子履约撤销发货引擎：
 * 在同一 D1 batch 内成对写入：
 * 1. 恢复 product_variants.stock_quantity + changes()=1；
 * 2. 原子恢复 inventory_balances（on_hand += unshipQty, reserved += restoreReservedQty）；
 * 3. 若活跃态需恢复预留（restoreReservedQty > 0），同步更新本行 order_line_reservations（带版本 CAS）；
 * 4. 成对写入物理事件 order_unshipment(+unshipQty) 与预留恢复事件 reservation_hold(+restoreReservedQty)，
 *    保证事件重放与现行余额严格守恒。
 */
export function buildUnifiedFulfillmentUnshipStatements(
  db,
  {
    orderId,
    orderLineId,
    variantId,
    unshipQty,
    restoreReservedQty = 0,
    expectedLineHeldQty = null,
    expectedLineResVersion = null,
    metadata = {},
    timestamp = Date.now(),
    uuidFn = generateId,
  }
) {
  const safeUnshipQty = Math.trunc(Number(unshipQty));
  const safeRestoreReservedQty = Math.trunc(Number(restoreReservedQty) || 0);
  if (!Number.isFinite(safeUnshipQty) || safeUnshipQty <= 0) {
    throw new Error('buildUnifiedFulfillmentUnshipStatements requires positive unshipQty');
  }
  if (!Number.isFinite(safeRestoreReservedQty) || safeRestoreReservedQty < 0) {
    throw new Error('buildUnifiedFulfillmentUnshipStatements requires non-negative restoreReservedQty');
  }

  const stockDelta = buildVariantStockDeltaStatement(db, {
    variantId,
    quantityDelta: safeUnshipQty,
    timestamp,
  });

  const balanceRestoreStatement = buildBalanceDeltaUpsertStatement(db, {
    variantId,
    onHandDelta: safeUnshipQty,
    reservedDelta: safeRestoreReservedQty,
    timestamp,
    variantStockAlreadyApplied: true,
  });

  const lineReservationStatements =
    safeRestoreReservedQty > 0 && orderLineId && orderId
      ? buildOrderLineReservationDeltaStatements(db, {
          orderLineId,
          orderId,
          variantId,
          reservedDelta: safeRestoreReservedQty,
          expectedHeldQty: expectedLineHeldQty,
          expectedVersion: expectedLineResVersion,
          timestamp,
        })
      : [];

  const unshipmentAudit = buildInventoryEventAndLedgerStatements(db, {
    variantId,
    orderLineId,
    eventType: 'order_unshipment',
    quantityDelta: safeUnshipQty,
    referenceType: 'order',
    referenceId: orderId,
    metadata: {
      ...metadata,
      action: 'unship',
      restoreReservedQty: safeRestoreReservedQty,
    },
    timestamp,
    uuidFn,
  });

  const reservationHoldAudit =
    safeRestoreReservedQty > 0
      ? buildInventoryEventAndLedgerStatements(db, {
          variantId,
          orderLineId,
          eventType: 'reservation_hold',
          quantityDelta: safeRestoreReservedQty,
          referenceType: 'order',
          referenceId: orderId,
          metadata: {
            ...metadata,
            action: 'unship',
            reason: 'unshipment_restored',
          },
          timestamp,
          uuidFn,
        }).statements
      : [];

  return [
    stockDelta.statement,
    buildPreviousWriteAssertionStatement(db),
    balanceRestoreStatement,
    ...lineReservationStatements,
    ...unshipmentAudit.statements,
    ...reservationHoldAudit,
  ];
}
