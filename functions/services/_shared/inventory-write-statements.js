/**
 * 库存写入语句构建（共享，唯一入口）
 * ============================================
 *
 * 所有 product_variants.stock_quantity 与 inventory_balances 的写入必须经由
 * 此模块构建，保证（并发审查 C-H1/C-H2 的系统性修复）：
 *
 * 1. 拒绝钳制：不再使用 MAX(0, …) 静默吞掉负值——负库存是异常，必须让
 *    整个 batch 失败并回滚，否则 inventory_ledger 与余额会永久背离、无法对账；
 * 2. 数据库层兜底：inventory_balances 的 CHECK(on_hand>=0 AND reserved>=0 AND
 *    available>=0)（migration 0099）使任何越限写入在语句级直接失败；
 * 3. 单语句原子性：余额三列（on_hand/reserved/available）在同一条 UPSERT 内
 *    一致推导（available = MAX(on_hand - reserved, 0)，展示层钳制语义），
 *    并发请求各自以读到的行状态为基线做相对增量，由 CHECK/谓词仲裁，
 *    无需 check-then-act；
 * 4. 写入者收敛：InventoryService（库存事件）、DemandService（订单状态机预留）
 *    共用同一构建器，语义不再漂移；
 *    inventory_balances.reserved 的唯一写入者是 DemandService（单一写入者
 *    模型，审查 B1）：行级 reserve/ship/release 命令一律不触碰该池——
 *    行级 ship 释放从未持有的份额会把池打成负数（0099 CHECK），confirmed
 *    订单还会被终态全量释放双重扣减；行级预留的容量约束由 reserve 时的
 *    available 预检 + ship 时的 on_hand 守卫增量保证；
 * 5. 需求预留释放钳位（buildBalanceReservedClampedReleaseStatement）：
 *    历史漂移（预留记账修复前的数据）可能让 release 越限，若严格失败会
 *    造成"订单状态已提交但预留无法释放"的卡死；释放路径钳位到 0 并由
 *    调用方（DemandService）记录实际释放量与漂移告警，自愈式收敛。
 *    这是本模块唯一的钳位例外，on_hand 仍严格拒绝负值。
 *
 * 失败语义：越限写入抛出 SQLite 约束错误 → 调用方通过
 * normalizeInventoryWriteError / runGuardedBatch 映射为 ConflictError。
 */
import { ConflictError } from '../../lib/hono/errors.js';
import { isCheckConstraintError, isPreviousWriteAssertionError } from '../../lib/db/errors.js';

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
 * 构建 product_variants.stock_quantity 相对增量语句。
 *
 * 负增量带 `stock_quantity + ? >= 0` 谓词（changes()=0 → 断言语句失败 →
 * batch 回滚）；正增量无条件写。与 inventory_balances.on_hand 的变更必须
 * 出现在同一个 batch 中。
 *
 * @returns {{statement: D1PreparedStatement, guarded: boolean}}
 */
export function buildVariantStockDeltaStatement(db, { variantId, quantityDelta, timestamp }) {
  if (quantityDelta >= 0) {
    return {
      guarded: false,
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
 * 构建 inventory_balances 相对增量 UPSERT。
 *
 * 语义约定（与 InventoryBusinessWorkflow 业务规格一致）：
 * - on_hand / reserved 相对增量，越限（< 0）由 0099 CHECK 约束拒绝并回滚；
 * - available 恒重算为 MAX(on_hand - reserved, 0)（钳制展示语义）；
 * - 订单级预留（DemandService）是需求驱动的软锁定，允许 reserved > on_hand
 *   （预订/backorder 模式），因此本构建器不做 available 下限守卫；
 * - 行级预留（reserve 命令）不写本表（单一写入者模型，审查 B1）——其容量
 *   仲裁由 OrderLineFulfillmentService.reserve 的 allocation INSERT..SELECT
 *   汇总谓词完成（R6/F6）。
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

/**
 * changes() 断言语句：前一条 UPDATE/UPSERT 未命中（changes()=0）时，
 * json_extract 解析非 JSON 字面量抛出 "malformed JSON" 错误，使 batch 回滚。
 * 由 runGuardedBatch 将该错误映射为 ConflictError。
 *
 * 注（F13 清理）：旧 buildGuardedHoldUpsertStatement（行级硬预留 UPSERT）
 * 已删除——B1 单一写入者模型下行级命令不写 inventory_balances，行级预留
 * 的容量仲裁由 OrderLineFulfillmentService.reserve 的 INSERT..SELECT 汇总
 * 谓词在语句执行时点完成（R6/F6）。
 */
export function buildChangesAssertionStatement(db) {
  return db.prepare(
    "SELECT json_extract(CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json' END, '$') AS guard_ok"
  );
}
