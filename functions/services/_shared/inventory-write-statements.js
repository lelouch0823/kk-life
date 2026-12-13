/**
 * 库存写入语句构建（共享，唯一入口）
 * ============================================
 *
 * 所有 product_variants.stock_quantity 与 inventory_balances 的写入必须经由
 * 此模块构建，保证（并发审查 C-H1/C-H2 与 Wave 1A SOTA 升级）：
 *
 * 1. 拒绝钳制：不再使用 MAX(0, …) 静默吞掉 on_hand 负值——负库存是异常，必须让
 *    整个 batch 失败并回滚，否则 inventory_ledger 与余额会永久背离、无法对账；
 * 2. 数据库层兜底：inventory_balances 的 CHECK(on_hand>=0 AND reserved>=0 AND
 *    available>=0)（migration 0099）使任何越限写入在语句级直接失败；
 * 3. 单语句原子性：余额三列（on_hand/reserved/available）在同一条语句内
 *    一致推导（available = MAX(on_hand - reserved, 0)，展示层钳制语义），
 *    并发请求各自以读到的行状态为基线做相对增量，由 CHECK/谓词仲裁，
 *    无需 check-then-act；
 * 4. 正负增量统一守卫：buildVariantStockDeltaStatement 对正增量与负增量均返回
 *    guarded: true，确保针对不存在 variantId 的正增量也会触发 changes() = 1 断言回滚，
 *    绝不向 inventory_balances / inventory_ledger 写入孤儿记录；
 * 5. 统一履约发货与净差额预留原语：
 *    - buildInitialBalanceStatement：安全初始化余额行（强制 MAX(0, initialStock)）；
 *    - buildAtomicFulfillmentShipBalanceStatement：单语句原子扣减 on_hand 并消费本单
 *      持有 reserved，SQL 下沉 on_hand >= shipQty 与非预留差额
 *      (on_hand - reserved) >= unreservedDelta 守卫 + changes() = 1 断言；
 *    - buildBalanceReservedNetDeltaStatement：单条净差额 UPSERT，替代已确认改量时的
 *      伪造 void 两步过渡；
 * 6. 需求预留释放钳位（buildBalanceReservedClampedReleaseStatement）：
 *    历史漂移（预留记账修复前的数据）可能让 release 越限，释放路径钳位到 0 并由
 *    调用方（DemandService）记录实际释放量与漂移告警，自愈式收敛。
 *    这是本模块唯一的钳位例外，on_hand 仍严格拒绝负值。
 *
 * 失败语义：越限写入抛出 SQLite 约束错误 → 调用方通过
 * normalizeInventoryWriteError / runGuardedBatch 映射为 ConflictError。
 */
import { ConflictError } from '../../lib/hono/errors.js';
import {
  buildChangesAssertionStatement,
  buildPreviousWriteAssertionStatement,
} from '../../lib/db/assertions.js';
import { isCheckConstraintError, isPreviousWriteAssertionError } from '../../lib/db/errors.js';

export { buildChangesAssertionStatement, buildPreviousWriteAssertionStatement };

/**
 * 仅匹配库存余额约束（inventory_balances CHECK）或 changes() 断言失败（malformed json）。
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
    lower.includes('on_hand') ||
    lower.includes('reserved')
  );
}

/**
 * 将 batch 执行错误规范化：库存越限 → 409 冲突，保留其余错误语义。
 * 与 runGuardedBatch 的 changes() 断言（"malformed json"）互补。
 */
export function normalizeInventoryWriteError(error, conflictMessage) {
  if (isInventoryConstraintError(error)) {
    return new ConflictError(
      conflictMessage || '库存余额越限（库存不足或超预留），操作已回滚'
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
 * 构建 product_variants.stock_quantity 相对增量语句。
 *
 * 同时兼容对象调用 `(db, { variantId, quantityDelta, timestamp })` 与位置参数调用
 * `(db, variantId, quantityDelta, timestamp)`。
 * 正增量与负增量均返回 `guarded: true`：
 * - 负增量带 `COALESCE(stock_quantity, 0) + ? >= 0` 下限谓词；
 * - 正增量带 `WHERE id = ?` 存在性守卫；
 * 任一情形命中 0 行均应紧随 changes() = 1 断言触发整批回滚。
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
 * 在单条 SQL 内同步扣减 on_hand 与消费本单已持有 reserved，并下沉并发防超发守卫：
 * - 强制 `COALESCE(on_hand, 0) >= shipQty`；
 * - 当存在超出本单预留份额的非预留发货量 `unreservedDelta = shipQty - consumeReservedQty > 0`
 *   时，强制 `(COALESCE(on_hand, 0) - COALESCE(reserved, 0)) >= unreservedDelta`，
 *   杜绝并发发货盗用其他已确认订单的预留库存；
 * - 当 `unreservedDelta = 0`（纯消费本单既有预留）时，允许在 backorder 场景（reserved > on_hand）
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
 *
 * 用于已确认订单改量或统一状态机同步预留份额（正值追加预留、负值净释放并钳位至 0），
 * 替代“先伪造 void 释放再重新 hold”的两批写入，彻底消除两批间隙的幽灵可用库存。
 *
 * @param {D1Database} db
 * @param {{ variantId: string, reservedDelta: number, timestamp?: number }} options
 * @returns {D1PreparedStatement}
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
 *
 * 语义约定（与 InventoryBusinessWorkflow 业务规格一致）：
 * - on_hand / reserved 相对增量，越限（< 0）由 0099 CHECK 约束拒绝并回滚；
 * - available 恒重算为 MAX(on_hand - reserved, 0)（钳制展示语义）；
 * - 订单级预留（DemandService）是需求驱动的软锁定，允许 reserved > on_hand
 *   （预订/backorder 模式），因此本构建器不做 available 下限守卫；
 *
 * @returns {D1PreparedStatement}
 */
export function buildBalanceDeltaUpsertStatement(db, {
  variantId,
  onHandDelta,
  reservedDelta,
  timestamp,
  variantStockAlreadyApplied = false,
}) {
  // 若 inventory_balances 意外缺行，INSERT 分支优先以 product_variants.stock_quantity 为初始在手基线：
  // - 当调用方（InventoryService）已在同 batch 前序更新 product_variants.stock_quantity 时，不再重复叠加 onHandDelta；
  // - 否则（如 DemandService 或独立调用）在 pv.stock_quantity 基础上叠加 onHandDelta。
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
 *
 * reserved 钳位到下限 0 而不是让 CHECK 失败：DemandService 的订单级释放
 * 是状态机补偿路径（状态更新已提交后执行），严格失败会让订单停留
 * "状态已变、预留未释放"的中间态；钳位 + 实际释放量台账可自愈历史
 * 漂移。调用方应在同一 batch 前后 SELECT reserved 以计算实际释放量，
 * 实际值 ≠ 请求值时输出漂移告警供对账。
 *
 * @returns {D1PreparedStatement}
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
