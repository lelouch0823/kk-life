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
   * 构建成本分摊与差额 MAC 写入计划（不直接提交，可供 PurchaseOrderService 拼入单批原子事务）。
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

    const po = poOverride || (await this.repo.findById(poId));
    if (!po) {
      return {
        allocated: false,
        statementGroups: [],
        versionGuardStatements: [],
        allStatements: [],
        variantIds: [],
        productIds: [],
        totalStatements: 0,
      };
    }

    if (requireCompleted) {
      requireCompletedPurchaseOrderForAllocation(po);
    }

    const shippingCost = Number(po.actual_shipping_cost ?? po.estimated_shipping_cost ?? 0) || 0;
    const tariffCost = Number(po.actual_tariff_cost ?? po.estimated_tariff_cost ?? 0) || 0;

    const items = itemsOverride || (await this.repo.getItemsForAllocation(poId));
    if (!Array.isArray(items) || items.length === 0) {
      return {
        allocated: false,
        statementGroups: [],
        versionGuardStatements: [],
        allStatements: [],
        variantIds: [],
        productIds: [],
        totalStatements: 0,
      };
    }

    const hasReceivedItems = items.some((item) => getReceivedAllocationQty(item) > 0);
    if (!hasReceivedItems) {
      return {
        allocated: false,
        statementGroups: [],
        versionGuardStatements: [],
        allStatements: [],
        variantIds: [],
        productIds: [],
        totalStatements: 0,
      };
    }

    const currentVersion = Math.max(0, Math.trunc(Number(po.cost_allocation_version) || 0));
    const hasSettledColumnValue = items.some(
      (item) =>
        getReceivedAllocationQty(item) > 0 &&
        item.settled_landed_cost !== undefined &&
        item.settled_landed_cost !== null &&
        Number.isFinite(Number(item.settled_landed_cost))
    );
    const hasLegacyFreightOrTariff = items.some(
      (item) =>
        getReceivedAllocationQty(item) > 0 &&
        ((Number(item.allocated_freight) || 0) > 0 || (Number(item.allocated_tariff) || 0) > 0)
    );

    // 持久化状态为唯一真源：
    // cost_allocation_version > 0 或任一明细已写入 settled_landed_cost（或兼容 0123 前已有分摊额/旧标记）=> 走差额增量重分摊；
    // 否则为真正首次结算（unit_cost 尚未计入变体 MAC）。
    const isReallocation =
      currentVersion > 0 ||
      hasSettledColumnValue ||
      hasLegacyFreightOrTariff ||
      (await this._hasLegacyPersistedSettledMarker(poId));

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

    const allocationById = new Map();
    const macInputsByVariant = new Map();
    const previousCostByVariant = new Map();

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
      const itemNewLandedCost = itemQty > 0 ? (unitCost + perUnitFreight + perUnitTariff) * itemQty : 0;

      allocationById.set(item.id, {
        ...rawAllocation,
        settled_landed_cost: itemNewLandedCost,
      });

      if (!item.variant_id || itemQty <= 0) continue;

      const existing = macInputsByVariant.get(item.variant_id) || {
        quantity: 0,
        newTotalCost: 0,
      };
      existing.quantity += itemQty;
      existing.newTotalCost += itemNewLandedCost;
      macInputsByVariant.set(item.variant_id, existing);

      if (isReallocation) {
        const prevItemLandedCost =
          item.settled_landed_cost !== undefined &&
          item.settled_landed_cost !== null &&
          Number.isFinite(Number(item.settled_landed_cost))
            ? Number(item.settled_landed_cost)
            : (unitCost +
                (Number(item.allocated_freight) || 0) +
                (Number(item.allocated_tariff) || 0)) *
              itemQty;
        previousCostByVariant.set(
          item.variant_id,
          (previousCostByVariant.get(item.variant_id) || 0) + prevItemLandedCost
        );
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

    const buildVariantMacStatement = (variantId, input) => {
      const safeArrivedQty = Math.max(0, Number(input.quantity) || 0);
      const newTotalCost = Number(input.newTotalCost || 0);
      if (safeArrivedQty <= 0 && newTotalCost <= 0) return null;

      if (!isReallocation) {
        // 首次结算：标准存量加权移动平均（COALESCE 防 NULL 污染，CAST AS REAL 防 D1 INTEGER 整除截断）
        return this.db
          .prepare(
            `UPDATE product_variants
             SET cost_price = (
                   MAX(COALESCE(cost_price, 0.0), 0.0) * MAX(COALESCE(stock_quantity, 0) - ?, 0) + CAST(? AS REAL)
                 ) / CAST(MAX(COALESCE(stock_quantity, 0), ?) AS REAL),
                 updated_at = ?
             WHERE id = ?`
          )
          .bind(safeArrivedQty, newTotalCost, safeArrivedQty, timestamp, variantId);
      }

      const prevTotalCost = previousCostByVariant.get(variantId) || 0;
      const costDelta = newTotalCost - prevTotalCost;
      if (Math.abs(costDelta) < COST_DELTA_EPSILON) {
        return null;
      }

      // 差额增量重分摊（INV-02）：
      // 当在库量 > 本单到货量时按全部在库量摊入差额；部分售出使在库量 <= 本单到货量时，
      // 按本单到货量摊入单件差额，严禁反解抹零旧库成本，且显式 CAST AS REAL 杜绝 D1 INTEGER 整除截断。
      return this.db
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
        .bind(safeArrivedQty, costDelta, costDelta, safeArrivedQty, timestamp, variantId);
    };

    const itemsByVariant = new Map();
    const standaloneAllocations = [];
    for (const item of items) {
      const allocation = allocationById.get(item.id);
      if (!allocation) continue;
      if (item.variant_id && macInputsByVariant.has(item.variant_id)) {
        const list = itemsByVariant.get(item.variant_id) || [];
        list.push(allocation);
        itemsByVariant.set(item.variant_id, list);
      } else {
        standaloneAllocations.push(allocation);
      }
    }

    const statementGroups = [];
    for (const [variantId, input] of macInputsByVariant.entries()) {
      const variantAllocations = itemsByVariant.get(variantId) || [];
      const macStatement = buildVariantMacStatement(variantId, input);
      const groupStatements = [
        ...variantAllocations.map(buildItemAllocationStatement),
        ...(macStatement ? [macStatement] : []),
      ];
      if (groupStatements.length > 0) {
        statementGroups.push({ variantIds: [variantId], statements: groupStatements });
      }
    }
    for (const allocation of standaloneAllocations) {
      statementGroups.push({
        variantIds: [],
        statements: [buildItemAllocationStatement(allocation)],
      });
    }

    const versionGuardStatements = includeVersionGuard
      ? [
          this.db
            .prepare(
              `UPDATE purchase_orders
               SET cost_allocation_version = COALESCE(cost_allocation_version, 0) + 1,
                   updated_at = ?
               WHERE id = ?
                 AND status = ?
                 AND COALESCE(cost_allocation_version, 0) = ?`
            )
            .bind(timestamp, poId, expectedPoStatus, currentVersion),
          buildPreviousWriteAssertionStatement(this.db),
        ]
      : [];

    const allStatements = [
      ...versionGuardStatements,
      ...statementGroups.flatMap((group) => group.statements),
    ];

    return {
      allocated: statementGroups.length > 0,
      isReallocation,
      currentVersion,
      statementGroups,
      versionGuardStatements,
      allStatements,
      variantIds: [...macInputsByVariant.keys()].filter(Boolean),
      productIds: [...new Set(items.map((item) => item?.product_id).filter(Boolean))],
      totalStatements: allStatements.length,
    };
  }

  /**
   * 执行成本分摊并同步刷新商品投影。
   * 常规规模（总语句 <= 100）在单次 executeAtomicBatch 内原子提交（含 cost_allocation_version CAS）；
   * 超大采购单（>50 变体）首块即携带版本号 CAS 抢占并按变体原子组安全分块提交。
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

    try {
      if (plan.totalStatements <= D1_MAX_BATCH_SIZE) {
        await executeAtomicBatch(this.db, plan.allStatements);
        executedBatchCount = 1;
        committedVariantIds.push(...plan.variantIds);
      } else {
        let chunk = [...plan.versionGuardStatements];
        let chunkVariantIds = [];

        const flushChunk = async () => {
          if (chunk.length === 0) return;
          await executeAtomicBatch(this.db, chunk);
          executedBatchCount += 1;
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
        await flushChunk();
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
      if (isPreviousWriteAssertionError(error)) {
        throw new ConflictError('采购单成本分摊版本已变化，请刷新后重试');
      }
      throw error;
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
