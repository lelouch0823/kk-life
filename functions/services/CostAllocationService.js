/**
 * 成本分摊服务 (Cost Allocation Service)
 * =========================================
 *
 * 封装采购单运费/关税分摊与差额增量移动加权平均成本（MAC）核算：
 * - by_quantity: 按已收货件数比例分摊（最大余额法，整数分精确守恒）
 * - by_value: 按已收货金额比例分摊（最大余额法，整数分精确守恒）
 * - 差额增量 MAC（INV-02）：
 *   1. 首次结算（cost_allocation_version === 0 且无历史 settled 凭证）按经典加权公式计入；
 *   2. 后续重分摊基于 purchase_order_items.settled_landed_cost 计算精确差额 costDelta，
 *      按在库比例施加至当前 stock_quantity（MAX(stock_quantity, arrivedQty) 作为分母），
 *      彻底消除部分售出后反解抹零旧库成本与分母畸变；
 *   3. 以 purchase_orders.cost_allocation_version 乐观锁 CAS 替代脆弱的调用方 options.mode 猜测。
 *
 * @module services/CostAllocationService
 */

import { BadRequestError, ConflictError } from '../lib/hono/errors.js';
import { toNumber } from '../api/utils/number.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import { buildPreviousWriteAssertionStatement } from '../lib/db/assertions.js';
import { executeAtomicBatch } from '../lib/db/batch.js';
import { isPreviousWriteAssertionError } from '../lib/db/errors.js';
import { ProductProjectionRefreshService } from './ProductProjectionRefreshService.js';

const COST_SETTLED_COMMAND_TYPE = 'purchase_order_cost_settled';
const COST_SETTLED_IDEMPOTENCY_KEY = '__settled__';
const COST_DELTA_EPSILON = 1e-9;

function getReceivedAllocationQty(item = {}) {
  return Math.max(toNumber(item.received_qty), 0);
}

/**
 * 以"分"为整数单位的最大余额法：把 totalCents 按权重比例分配到各明细，
 * 保证 Σ(分得的分数) === totalCents 精确成立。
 */
function distributeCentsByWeight(items, totalCents, weightOf) {
  const weights = items.map((item) => Math.max(Number(weightOf(item)) || 0, 0));
  const weightSum = weights.reduce((sum, w) => sum + w, 0);
  if (!(weightSum > 0) || totalCents === 0) return weights.map(() => 0);

  const raw = weights.map((w) => (w / weightSum) * totalCents);
  const base = raw.map((v) => Math.floor(v));
  let remainder = totalCents - base.reduce((sum, c) => sum + c, 0);
  const order = raw
    .map((value, idx) => ({ idx, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction);

  for (let i = 0; remainder > 0 && i < order.length; i++, remainder--) {
    base[order[i].idx] += 1;
  }
  let cursor = 0;
  while (remainder > 0) {
    base[order[cursor % order.length].idx] += 1;
    remainder -= 1;
    cursor += 1;
  }
  return base;
}

/**
 * 把明细分得的"分"换算为单件金额（元）。
 * purchase_order_items.allocated_freight / allocated_tariff 为单件粒度，
 * 保证 Σ(单件 × 已收货件数) === 总额（分粒度精确）。
 */
function centsToPerUnitYuan(cents, qty) {
  return cents / Math.max(qty, 1) / 100;
}

function distributePerUnitByValue(items, total) {
  const result = new Map();
  const totalCents = Math.round((Number(total) || 0) * 100);
  const eligible = items.filter((item) => getReceivedAllocationQty(item) > 0);
  for (const item of items) result.set(item.id, 0);
  if (eligible.length === 0 || totalCents === 0) return result;

  const cents = distributeCentsByWeight(
    eligible,
    totalCents,
    (item) => (Number(item.unit_cost) || 0) * getReceivedAllocationQty(item)
  );
  eligible.forEach((item, idx) => {
    result.set(item.id, centsToPerUnitYuan(cents[idx], getReceivedAllocationQty(item)));
  });
  return result;
}

function requireCompletedPurchaseOrderForAllocation(po) {
  if (po?.status !== 'completed') {
    throw new BadRequestError('仅已结算采购单允许执行成本分摊');
  }
}

export class CostAllocationService {
  /**
   * @param {D1Database} db
   * @param {Object} deps
   * @param {import('../repositories/PurchaseOrderRepository.js').PurchaseOrderRepository} deps.repo
   * @param {import('../repositories/ProductVariantRepository.js').ProductVariantRepository} deps.variantRepo
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.repo = deps.repo;
    this.variantRepo = deps.variantRepo;
    this.productProjectionRefreshService =
      deps.productProjectionRefreshService || new ProductProjectionRefreshService(db);
    this.now = deps.now || (() => Date.now());
  }

  /**
   * 兼容 0123 迁移前已结算的历史采购单：读取 command_idempotency 中的历史 settled 标记。
   */
  async _hasLegacyPersistedSettledMarker(poId) {
    if (!poId || typeof this.db?.prepare !== 'function') return false;
    try {
      const stmt = this.db
        .prepare(
          `SELECT 1 AS settled
           FROM command_idempotency
           WHERE command_type = ?
             AND scope_key = ?
             AND idempotency_key = ?
             AND status = 'committed'
           LIMIT 1`
        )
        .bind(COST_SETTLED_COMMAND_TYPE, poId, COST_SETTLED_IDEMPOTENCY_KEY);
      if (typeof stmt?.first !== 'function') return false;
      const row = await stmt.first();
      return Boolean(row);
    } catch (error) {
      const msg = String(error?.message || error || '').toLowerCase();
      if (msg.includes('no such table') || msg.includes('unexpected sql')) {
        return false;
      }
      throw error;
    }
  }

  /**
   * P1-5：读取 `purchase_order_cost_allocations` 明细级成本分摊账本。
   * 兼容未建该表的纯 mock 或极简内存单测环境，自动回退至 `ledgerAvailable = false`。
   */
  async _loadCostAllocationLedgerState(poId, currentVersion) {
    const empty = {
      available: false,
      rowsByVersion: new Map(),
      lastAppliedByItemId: new Map(),
      maxTargetVersion: currentVersion,
    };
    if (!poId || typeof this.db?.prepare !== 'function') return empty;
    try {
      const stmt = this.db
        .prepare(
          `SELECT id, po_item_id, variant_id, target_version, prev_landed_cost, next_landed_cost, applied_at
           FROM purchase_order_cost_allocations
           WHERE purchase_order_id = ?
           ORDER BY target_version ASC, id ASC`
        )
        .bind(poId);
      if (typeof stmt?.all !== 'function') return empty;
      const result = await stmt.all();
      const rows = Array.isArray(result?.results) ? result.results : [];
      const rowsByVersion = new Map();
      const lastAppliedByItemId = new Map();
      let maxTargetVersion = currentVersion;

      for (const row of rows) {
        const version = Math.max(0, Math.trunc(Number(row.target_version) || 0));
        if (version > maxTargetVersion) maxTargetVersion = version;
        const versionMap = rowsByVersion.get(version) || new Map();
        versionMap.set(row.po_item_id, row);
        rowsByVersion.set(version, versionMap);

        if (row.applied_at != null) {
          const prev = lastAppliedByItemId.get(row.po_item_id);
          if (!prev || version >= Math.trunc(Number(prev.target_version) || 0)) {
            lastAppliedByItemId.set(row.po_item_id, row);
          }
        }
      }

      return {
        available: true,
        rowsByVersion,
        lastAppliedByItemId,
        maxTargetVersion,
      };
    } catch (error) {
      const msg = String(error?.message || error || '').toLowerCase();
      if (msg.includes('no such table') || msg.includes('unexpected sql')) {
        return empty;
      }
      throw error;
    }
  }

  /**
   * 构建成本分摊与差额 MAC 写入计划（支持 0129_ `purchase_order_cost_allocations` 明细级账本断点续跑）。
   *
   * @param {string} poId
   * @param {Object} [options]
   * @param {Object} [options.poOverride] - 覆盖采购单头（例如 PUT /:id 合并后的新费用或 arrived->completed 过渡头）
   * @param {Array} [options.itemsOverride] - 覆盖明细列表
   * @param {boolean} [options.requireCompleted=true] - 是否要求 PO 当前为 completed
   * @param {boolean} [options.includeVersionGuard=true] - 是否构建 purchase_orders.cost_allocation_version 乐观锁 CAS 语句
   * @param {string} [options.expectedPoStatus='completed'] - 版本号 CAS 的状态前提（arrived->completed 同批提交时可由状态语句前置保证）
   * @param {number} [options.timestamp]
   */
  async prepareAllocationPlan(poId, options = {}) {
    const {
      poOverride = null,
      itemsOverride = null,
      requireCompleted = true,
      includeVersionGuard = true,
      expectedPoStatus = 'completed',
      timestamp = this.now(),
    } = options;

    const emptyPlan = {
      allocated: false,
      ledgerAvailable: false,
      targetVersion: 0,
      planPersistStatements: [],
      statementGroups: [],
      singleBatchGroups: [],
      versionGuardStatements: [],
      allStatements: [],
      variantIds: [],
      productIds: [],
      totalStatements: 0,
    };

    const po = poOverride || (await this.repo.findById(poId));
    if (!po) return emptyPlan;

    if (requireCompleted) {
      requireCompletedPurchaseOrderForAllocation(po);
    }

    const shippingCost = Number(po.actual_shipping_cost ?? po.estimated_shipping_cost ?? 0) || 0;
    const tariffCost = Number(po.actual_tariff_cost ?? po.estimated_tariff_cost ?? 0) || 0;

    const items = itemsOverride || (await this.repo.getItemsForAllocation(poId));
    if (!Array.isArray(items) || items.length === 0) return emptyPlan;

    const hasReceivedItems = items.some((item) => getReceivedAllocationQty(item) > 0);
    if (!hasReceivedItems) return emptyPlan;

    const currentVersion = Math.max(0, Math.trunc(Number(po.cost_allocation_version) || 0));
    const ledgerState = await this._loadCostAllocationLedgerState(poId, currentVersion);
    const hasLegacySettledMarker =
      currentVersion > 0 || (await this._hasLegacyPersistedSettledMarker(poId));

    let allocations;
    if (po.allocation_method === 'by_value') {
      const totalValue = items.reduce(
        (sum, item) => sum + (Number(item.unit_cost) || 0) * getReceivedAllocationQty(item),
        0
      );
      if (totalValue === 0) {
        allocations = this._allocateByQuantity(items, shippingCost, tariffCost);
      } else {
        const freightByItem = distributePerUnitByValue(items, shippingCost);
        const tariffByItem = distributePerUnitByValue(items, tariffCost);
        allocations = items.map((item) => ({
          id: item.id,
          allocated_freight: freightByItem.get(item.id) || 0,
          allocated_tariff: tariffByItem.get(item.id) || 0,
        }));
      }
    } else {
      allocations = this._allocateByQuantity(items, shippingCost, tariffCost);
    }

    // 1. 计算每条明细的目标 landed_cost，并决定本次有效 targetVersion（支持同参数断点续跑与改费后新版本续算）
    const allocationById = new Map();
    for (const item of items) {
      const rawAllocation = allocations.find((entry) => entry.id === item.id) || {
        id: item.id,
        allocated_freight: 0,
        allocated_tariff: 0,
      };
      const itemQty = getReceivedAllocationQty(item);
      const unitCost = Number(item.unit_cost) || 0;
      const perUnitFreight = Number(rawAllocation.allocated_freight) || 0;
      const perUnitTariff = Number(rawAllocation.allocated_tariff) || 0;
      const itemNewLandedCost =
        itemQty > 0 ? (unitCost + perUnitFreight + perUnitTariff) * itemQty : 0;

      allocationById.set(item.id, {
        ...rawAllocation,
        settled_landed_cost: itemNewLandedCost,
        itemQty,
        unitCost,
      });
    }

    let targetVersion = Math.max(currentVersion + 1, ledgerState.maxTargetVersion);
    if (ledgerState.available) {
      const candidateVersionRows = ledgerState.rowsByVersion.get(targetVersion);
      if (candidateVersionRows && candidateVersionRows.size > 0) {
        let appliedCostChanged = false;
        for (const [poItemId, ledgerRow] of candidateVersionRows.entries()) {
          if (ledgerRow.applied_at == null) continue;
          const computed = allocationById.get(poItemId);
          const expectedNext = Number(computed?.settled_landed_cost || 0);
          if (Math.abs(expectedNext - Number(ledgerRow.next_landed_cost || 0)) > COST_DELTA_EPSILON) {
            appliedCostChanged = true;
            break;
          }
        }
        // 中途失败后费用本身被修改：推进到全新 targetVersion，避免污染已落账旧版本行；
        // 各明细依然严格基于自身 lastAppliedByItemId（已落账项算差额、未落账项算首次 MAC）！
        if (appliedCostChanged) {
          targetVersion += 1;
        }
      }
    }

    const activeVersionRows = ledgerState.available
      ? ledgerState.rowsByVersion.get(targetVersion) || new Map()
      : new Map();

    // 2. 逐明细判定是否已完成当前 targetVersion、历史是否已落账，以及准确的 prevLandedCost
    const macInputsByVariant = new Map();
    const pendingItemsByVariant = new Map();
    const standaloneAllocations = [];
    const planPersistStatements = [];
    let anyReallocation = false;
    let hasAlreadyAppliedInTargetVersion = false;

    const buildPlanUpsertStatement = (entry, appliedAtValue = null) =>
      this.db
        .prepare(
          `INSERT INTO purchase_order_cost_allocations (
             id, purchase_order_id, po_item_id, variant_id, target_version,
             prev_landed_cost, next_landed_cost, applied_at, created_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(po_item_id, target_version) DO UPDATE SET
             prev_landed_cost = excluded.prev_landed_cost,
             next_landed_cost = excluded.next_landed_cost,
             applied_at = COALESCE(purchase_order_cost_allocations.applied_at, excluded.applied_at)
           WHERE purchase_order_cost_allocations.applied_at IS NULL`
        )
        .bind(
          crypto.randomUUID(),
          poId,
          entry.id,
          entry.variantId || '',
          targetVersion,
          entry.prevLandedCost,
          entry.settled_landed_cost,
          appliedAtValue,
          timestamp
        );

    const buildMarkLedgerAppliedStatements = (poItemId) => [
      this.db
        .prepare(
          `UPDATE purchase_order_cost_allocations
           SET applied_at = ?
           WHERE po_item_id = ?
             AND target_version = ?
             AND applied_at IS NULL`
        )
        .bind(timestamp, poItemId, targetVersion),
      buildPreviousWriteAssertionStatement(this.db),
    ];

    for (const item of items) {
      const allocation = allocationById.get(item.id);
      if (!allocation) continue;

      const existingTargetRow = activeVersionRows.get(item.id);
      if (existingTargetRow && existingTargetRow.applied_at != null) {
        hasAlreadyAppliedInTargetVersion = true;
        continue;
      }

      const itemQty = allocation.itemQty;
      const unitCost = allocation.unitCost;
      const lastApplied = ledgerState.lastAppliedByItemId.get(item.id) || null;
      const hasItemSettledColumn =
        item.settled_landed_cost !== undefined &&
        item.settled_landed_cost !== null &&
        Number.isFinite(Number(item.settled_landed_cost));
      const hasItemLegacyAlloc =
        (Number(item.allocated_freight) || 0) > 0 || (Number(item.allocated_tariff) || 0) > 0;

      // 逐明细判定是否已结算：绝不因 PO 头或同单其他已落账明细误判尚未落账变体为“重分摊”
      let itemPreviouslySettled = false;
      let prevItemLandedCost = 0;
      if (itemQty > 0) {
        if (lastApplied) {
          itemPreviouslySettled = true;
          prevItemLandedCost = Number(lastApplied.next_landed_cost) || 0;
        } else if (hasItemSettledColumn) {
          itemPreviouslySettled = true;
          prevItemLandedCost = Number(item.settled_landed_cost);
        } else if (hasLegacySettledMarker || hasItemLegacyAlloc) {
          itemPreviouslySettled = true;
          prevItemLandedCost =
            (unitCost +
              (Number(item.allocated_freight) || 0) +
              (Number(item.allocated_tariff) || 0)) *
            itemQty;
        }
      }

      if (itemPreviouslySettled) {
        anyReallocation = true;
      }

      const enrichedAllocation = {
        ...allocation,
        variantId: item.variant_id || null,
        itemPreviouslySettled,
        prevLandedCost: prevItemLandedCost,
      };

      if (ledgerState.available && itemQty > 0) {
        planPersistStatements.push(buildPlanUpsertStatement(enrichedAllocation, null));
      }

      if (item.variant_id && itemQty > 0) {
        const list = pendingItemsByVariant.get(item.variant_id) || [];
        list.push(enrichedAllocation);
        pendingItemsByVariant.set(item.variant_id, list);

        const bucket = macInputsByVariant.get(item.variant_id) || {
          firstTimeQty: 0,
          firstTimeTotalCost: 0,
          reallocationQty: 0,
          reallocationCostDelta: 0,
        };
        if (!itemPreviouslySettled) {
          bucket.firstTimeQty += itemQty;
          bucket.firstTimeTotalCost += enrichedAllocation.settled_landed_cost;
        } else {
          bucket.reallocationQty += itemQty;
          bucket.reallocationCostDelta +=
            enrichedAllocation.settled_landed_cost - prevItemLandedCost;
        }
        macInputsByVariant.set(item.variant_id, bucket);
      } else {
        standaloneAllocations.push(enrichedAllocation);
      }
    }

    const buildItemAllocationStatement = (allocation) =>
      this.db
        .prepare(
          `UPDATE purchase_order_items
           SET allocated_freight = ?, allocated_tariff = ?, settled_landed_cost = ?
           WHERE id = ?`
        )
        .bind(
          allocation.allocated_freight,
          allocation.allocated_tariff,
          allocation.settled_landed_cost,
          allocation.id
        );

    const buildVariantMacStatements = (variantId, bucket) => {
      const macStmts = [];
      if (bucket.firstTimeQty > 0 || bucket.firstTimeTotalCost > 0) {
        const safeArrivedQty = Math.max(0, Number(bucket.firstTimeQty) || 0);
        const newTotalCost = Number(bucket.firstTimeTotalCost || 0);
        if (safeArrivedQty > 0 || newTotalCost > 0) {
          // 首次结算：标准存量加权移动平均（COALESCE 防 NULL 污染，CAST AS REAL 防 D1 INTEGER 整除截断）
          macStmts.push(
            this.db
              .prepare(
                `UPDATE product_variants
                 SET cost_price = (
                       MAX(COALESCE(cost_price, 0.0), 0.0) * MAX(COALESCE(stock_quantity, 0) - ?, 0) + CAST(? AS REAL)
                     ) / CAST(MAX(COALESCE(stock_quantity, 0), ?) AS REAL),
                     updated_at = ?
                 WHERE id = ?`
              )
              .bind(safeArrivedQty, newTotalCost, safeArrivedQty, timestamp, variantId)
          );
        }
      }

      if (bucket.reallocationQty > 0 && Math.abs(bucket.reallocationCostDelta) >= COST_DELTA_EPSILON) {
        const safeArrivedQty = Math.max(0, Number(bucket.reallocationQty) || 0);
        const costDelta = Number(bucket.reallocationCostDelta || 0);
        // 差额增量重分摊（INV-02）：基于该明细自身上次已落账成本精确算差额，严禁反解抹零旧库成本
        macStmts.push(
          this.db
            .prepare(
              `UPDATE product_variants
               SET cost_price = CASE
                     WHEN COALESCE(stock_quantity, 0) > ? THEN
                       MAX(0.0, COALESCE(cost_price, 0.0) + (CAST(? AS REAL) / CAST(COALESCE(stock_quantity, 1) AS REAL)))
                     ELSE
                       MAX(0.0, COALESCE(cost_price, 0.0) + (CAST(? AS REAL) / CAST(? AS REAL)))
                   END,
                   updated_at = ?
               WHERE id = ?`
            )
            .bind(safeArrivedQty, costDelta, costDelta, safeArrivedQty, timestamp, variantId)
        );
      }
      return macStmts;
    };

    const statementGroups = [];
    const singleBatchGroups = [];
    for (const [variantId, bucket] of macInputsByVariant.entries()) {
      const variantAllocations = pendingItemsByVariant.get(variantId) || [];
      const macStatements = buildVariantMacStatements(variantId, bucket);
      const itemStatements = variantAllocations.map(buildItemAllocationStatement);

      const chunkLedgerStatements = ledgerState.available
        ? variantAllocations.flatMap((entry) => buildMarkLedgerAppliedStatements(entry.id))
        : [];
      const singleBatchLedgerStatements = ledgerState.available
        ? variantAllocations.flatMap((entry) => [
            buildPlanUpsertStatement(entry, timestamp),
            buildPreviousWriteAssertionStatement(this.db),
          ])
        : [];

      const chunkGroupStmts = [...itemStatements, ...macStatements, ...chunkLedgerStatements];
      const singleGroupStmts = [
        ...itemStatements,
        ...macStatements,
        ...singleBatchLedgerStatements,
      ];
      if (chunkGroupStmts.length > 0) {
        statementGroups.push({ variantIds: [variantId], statements: chunkGroupStmts });
        singleBatchGroups.push({ variantIds: [variantId], statements: singleGroupStmts });
      }
    }

    for (const allocation of standaloneAllocations) {
      const baseStmt = buildItemAllocationStatement(allocation);
      const needsLedger = ledgerState.available && allocation.itemQty > 0;
      statementGroups.push({
        variantIds: [],
        statements: needsLedger
          ? [baseStmt, ...buildMarkLedgerAppliedStatements(allocation.id)]
          : [baseStmt],
      });
      singleBatchGroups.push({
        variantIds: [],
        statements: needsLedger
          ? [
              baseStmt,
              buildPlanUpsertStatement(allocation, timestamp),
              buildPreviousWriteAssertionStatement(this.db),
            ]
          : [baseStmt],
      });
    }

    // 3. P1-5 核心不变量：只有在目标版本全部明细账本行均已应用（applied_at IS NOT NULL）后，
    //    才由批尾单句推进 purchase_orders.cost_allocation_version，杜绝版本号提前推进导致断点永久丢失！
    const versionGuardStatements = includeVersionGuard
      ? [
          ledgerState.available
            ? this.db
                .prepare(
                  `UPDATE purchase_orders
                   SET cost_allocation_version = ?,
                       updated_at = ?
                   WHERE id = ?
                     AND status = ?
                     AND COALESCE(cost_allocation_version, 0) = ?
                     AND NOT EXISTS (
                       SELECT 1
                       FROM purchase_order_cost_allocations
                       WHERE purchase_order_id = ?
                         AND target_version = ?
                         AND applied_at IS NULL
                     )`
                )
                .bind(
                  targetVersion,
                  timestamp,
                  poId,
                  expectedPoStatus,
                  currentVersion,
                  poId,
                  targetVersion
                )
            : this.db
                .prepare(
                  `UPDATE purchase_orders
                   SET cost_allocation_version = ?,
                       updated_at = ?
                   WHERE id = ?
                     AND status = ?
                     AND COALESCE(cost_allocation_version, 0) = ?`
                )
                .bind(targetVersion, timestamp, poId, expectedPoStatus, currentVersion),
          buildPreviousWriteAssertionStatement(this.db),
        ]
      : [];

    const hasPendingWork = statementGroups.length > 0;
    const needsFinalizeOnly = !hasPendingWork && hasAlreadyAppliedInTargetVersion && includeVersionGuard;
    const allStatements = hasPendingWork
      ? [...singleBatchGroups.flatMap((group) => group.statements), ...versionGuardStatements]
      : needsFinalizeOnly
        ? [...versionGuardStatements]
        : [];

    return {
      allocated: hasPendingWork || needsFinalizeOnly,
      isReallocation: anyReallocation,
      ledgerAvailable: ledgerState.available,
      currentVersion,
      targetVersion,
      planPersistStatements,
      statementGroups,
      singleBatchGroups,
      versionGuardStatements,
      allStatements,
      variantIds: [...macInputsByVariant.keys()].filter(Boolean),
      productIds: [...new Set(items.map((item) => item?.product_id).filter(Boolean))],
      totalStatements: allStatements.length,
    };
  }

  /**
   * 执行成本分摊并同步刷新商品投影。
   * - 常规规模（单批 <= 100 语句）：在单次 executeAtomicBatch 内原子写入明细账本、MAC 与批尾版本号推进；
   * - 超大采购单（> 100 语句）：先持久化 `purchase_order_cost_allocations`（applied_at = NULL），
   *   再按变体原子组幂等分块应用（仅处理 `applied_at IS NULL`），全部块完成后才单句推进 `cost_allocation_version`。
   */
  async allocateCosts(poId, options = {}) {
    const plan = await this.prepareAllocationPlan(poId, {
      ...options,
      requireCompleted: true,
      includeVersionGuard: true,
      expectedPoStatus: 'completed',
    });

    if (!plan.allocated) {
      return {
        allocated: false,
        variantIds: [],
        productIds: [],
      };
    }

    const committedVariantIds = [];
    let executedBatchCount = 0;
    let appliedBusinessChunks = 0;

    try {
      if (plan.totalStatements <= D1_MAX_BATCH_SIZE) {
        await executeAtomicBatch(this.db, plan.allStatements);
        executedBatchCount = 1;
        appliedBusinessChunks = 1;
        committedVariantIds.push(...plan.variantIds);
      } else {
        // Phase 1：超大 PO 先将目标版本计划持久化进 purchase_order_cost_allocations（applied_at = NULL）
        if (plan.ledgerAvailable && plan.planPersistStatements.length > 0) {
          for (let i = 0; i < plan.planPersistStatements.length; i += D1_MAX_BATCH_SIZE) {
            const persistChunk = plan.planPersistStatements.slice(i, i + D1_MAX_BATCH_SIZE);
            await executeAtomicBatch(this.db, persistChunk);
          }
        }

        // Phase 2：按变体原子组逐块应用（每块 <= 100 语句，且不含版本推进，确保任一块失败时 version 仍为旧值）
        let chunk = [];
        let chunkVariantIds = [];

        const flushChunk = async (extraTailStatements = []) => {
          const statementsToRun =
            extraTailStatements.length > 0 ? [...chunk, ...extraTailStatements] : chunk;
          if (statementsToRun.length === 0) return;
          await executeAtomicBatch(this.db, statementsToRun);
          executedBatchCount += 1;
          if (chunkVariantIds.length > 0 || chunk.length > 0) {
            appliedBusinessChunks += 1;
          }
          if (chunkVariantIds.length > 0) {
            committedVariantIds.push(...chunkVariantIds);
          }
          chunk = [];
          chunkVariantIds = [];
        };

        for (const group of plan.statementGroups) {
          if (group.statements.length > D1_MAX_BATCH_SIZE) {
            throw new BadRequestError(
              `单个变体在采购单中包含过多明细（${group.statements.length} > ${D1_MAX_BATCH_SIZE}），请拆分采购单明细后重试`
            );
          }
          if (chunk.length > 0 && chunk.length + group.statements.length > D1_MAX_BATCH_SIZE) {
            await flushChunk();
          }
          chunk.push(...group.statements);
          chunkVariantIds.push(...group.variantIds);
        }

        // Phase 3：全部变体应用完成后才推进 purchase_orders.cost_allocation_version
        if (
          plan.versionGuardStatements.length > 0 &&
          chunk.length + plan.versionGuardStatements.length <= D1_MAX_BATCH_SIZE
        ) {
          await flushChunk(plan.versionGuardStatements);
        } else {
          await flushChunk();
          if (plan.versionGuardStatements.length > 0) {
            await executeAtomicBatch(this.db, plan.versionGuardStatements);
            executedBatchCount += 1;
          }
        }
      }
    } catch (error) {
      if (committedVariantIds.length > 0 && this.productProjectionRefreshService) {
        try {
          await this.productProjectionRefreshService.refreshByVariantIds(committedVariantIds);
        } catch (refreshError) {
          console.error(
            '[CostAllocationService] partial projection refresh failed:',
            refreshError
          );
        }
      }
      const mappedError = isPreviousWriteAssertionError(error)
        ? new ConflictError('采购单成本分摊版本已变化，请刷新后重试')
        : error;
      if (appliedBusinessChunks > 0 && mappedError && typeof mappedError === 'object') {
        mappedError.partialApplied = true;
        mappedError.committedVariantIds = [...committedVariantIds];
      }
      throw mappedError;
    }

    if (plan.variantIds.length > 0 && this.productProjectionRefreshService) {
      await this.productProjectionRefreshService.refreshByVariantIds(plan.variantIds);
    }

    return {
      allocated: executedBatchCount > 0,
      variantIds: plan.variantIds,
      productIds: plan.productIds,
    };
  }

  /**
   * 按已收货件数分摊（最大余额法，单件粒度）
   */
  _allocateByQuantity(items, shippingCost, tariffCost) {
    const zero = () =>
      items.map((item) => ({ id: item.id, allocated_freight: 0, allocated_tariff: 0 }));
    const eligible = items.filter((item) => getReceivedAllocationQty(item) > 0);
    if (eligible.length === 0) return zero();

    const distribute = (total) => {
      const totalCents = Math.round((Number(total) || 0) * 100);
      const cents = distributeCentsByWeight(eligible, totalCents, (item) =>
        getReceivedAllocationQty(item)
      );
      return new Map(
        eligible.map((item, idx) => [
          item.id,
          centsToPerUnitYuan(cents[idx], getReceivedAllocationQty(item)),
        ])
      );
    };

    const freightAllocations = distribute(shippingCost);
    const tariffAllocations = distribute(tariffCost);

    return items.map((item) => ({
      id: item.id,
      allocated_freight: freightAllocations.get(item.id) || 0,
      allocated_tariff: tariffAllocations.get(item.id) || 0,
    }));
  }
}
