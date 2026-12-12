/**
 * 成本分摊服务 (Cost Allocation Service)
 * =========================================
 *
 * 封装采购单运费/关税分摊逻辑：
 * - by_quantity: 按件数平均分摊
 * - by_value: 按已收货金额比例分摊
 *
 * @module services/CostAllocationService
 */

import { BadRequestError } from '../lib/hono/errors.js';
import { toNumber } from '../api/utils/number.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import { ProductProjectionRefreshService } from './ProductProjectionRefreshService.js';

const COST_SETTLED_COMMAND_TYPE = 'purchase_order_cost_settled';
const COST_SETTLED_IDEMPOTENCY_KEY = '__settled__';

function getReceivedAllocationQty(item = {}) {
  return Math.max(toNumber(item.received_qty), 0);
}

/**
 * 以"分"为整数单位的最大余额法：把 totalCents 按权重比例分配到各明细，
 * 保证 Σ(分得的分数) === totalCents 精确成立（审查 B2 修复的核心不变量）。
 * @param {Array<Object>} items 参与分配的明细
 * @param {number} totalCents 待分配总额（分）
 * @param {(item: Object) => number} weightOf 权重函数
 * @returns {number[]} 每明细分得的"分"数（与 items 索引对齐）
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
  // 兜底：浮点极端情况下余量可能超出明细数，循环均摊剩余部分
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
 *
 * purchase_order_items.allocated_freight / allocated_tariff 的列语义是
 * "分摊后的单件运费/关税"（migration 0035），MAC 重算按
 * (unit_cost + allocated_freight + allocated_tariff) × received_qty 计入，
 * 因此分摊结果必须写到单件粒度：Σ(perUnit_i × qty_i) === 总额。
 * @param {number} cents 明细分得的分数
 * @param {number} qty 明细已收货件数（>0，由调用方保证）
 * @returns {number} 单件金额（元）
 */
function centsToPerUnitYuan(cents, qty) {
  return cents / Math.max(qty, 1) / 100;
}

/**
 * 按已收货金额（unit_cost × received_qty）比例把总额分配到各明细，
 * 返回单件金额：Σ(单件分摊 × 已收货数量) 与总额精确相等（分粒度）。
 * @param {Array<Object>} items 采购单明细
 * @param {number} total 待分配总额（元）
 * @returns {Map<string, number>} itemId -> 单件分摊金额（元）
 */
function distributePerUnitByValue(items, total) {
  const result = new Map();
  // 元 → 分必须显式 ×100：total 以元传入，漏乘会把分摊额缩小 100 倍（审查 B2）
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
   * @param {Object} deps - 依赖注入
   * @param {import('../repositories/PurchaseOrderRepository.js').PurchaseOrderRepository} deps.repo
   * @param {import('../repositories/ProductVariantRepository.js').ProductVariantRepository} deps.variantRepo
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.repo = deps.repo;
    this.variantRepo = deps.variantRepo;
    this.productProjectionRefreshService =
      deps.productProjectionRefreshService || new ProductProjectionRefreshService(db);
  }

  async _hasPersistedSettledMarker(poId) {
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

  _buildSettledMarkerStatement(poId, timestamp) {
    if (!poId || typeof this.db?.prepare !== 'function') return null;
    const commandId = `po-cost-settled:${poId}`;
    return this.db
      .prepare(
        `INSERT OR IGNORE INTO command_idempotency (
          id,
          command_type,
          scope_key,
          idempotency_key,
          command_id,
          request_fingerprint,
          response_json,
          status,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'committed', ?, ?)`
      )
      .bind(
        commandId,
        COST_SETTLED_COMMAND_TYPE,
        poId,
        COST_SETTLED_IDEMPOTENCY_KEY,
        commandId,
        JSON.stringify({ purchase_order_id: poId }),
        JSON.stringify({ settled: true }),
        timestamp,
        timestamp
      );
  }

  /**
   * 分摊运费和关税到各明细项，并同步更新变体移动加权平均成本（MAC）及商品投影。
   * 支持两种分摊方式：
   * - by_quantity: 按件数平均分摊
   * - by_value: 按商品入货金额比例分摊
   *
   * @param {string} poId
   * @param {{ mode?: 'initial' | 'reallocate' }} [options]
   *   - 'initial': 采购单从 arrived -> completed 首次结算（unit_cost 尚未计入 MAC）
   *   - 'reallocate': 已结算采购单修改费用或手动重分摊（unit_cost + 旧分摊额已计入 MAC，须反解后重算）
   */
  async allocateCosts(poId, options = {}) {
    const po = await this.repo.findById(poId);
    if (!po) return { allocated: false, variantIds: [], productIds: [] };
    requireCompletedPurchaseOrderForAllocation(po);

    // 优先使用实际费用，未填则使用预估费用
    const shippingCost = Number(po.actual_shipping_cost ?? po.estimated_shipping_cost ?? 0) || 0;
    const tariffCost = Number(po.actual_tariff_cost ?? po.estimated_tariff_cost ?? 0) || 0;

    const items = await this.repo.getItemsForAllocation(poId);
    if (items.length === 0) return { allocated: false, variantIds: [], productIds: [] };

    const hasReceivedItems = items.some((item) => getReceivedAllocationQty(item) > 0);
    if (!hasReceivedItems) {
      return { allocated: false, variantIds: [], productIds: [] };
    }

    const hasStoredFreightOrTariff = items.some(
      (item) =>
        getReceivedAllocationQty(item) > 0 &&
        ((Number(item.allocated_freight) || 0) > 0 || (Number(item.allocated_tariff) || 0) > 0)
    );
    // 稳健判定本单 unit_cost 基数是否已计入过 MAC（依托 DB 持久化幂等状态，不依赖跨 Worker 失效的内存 Set）：
    // 1. 显式传入 mode='initial'（唯一来自 arrived -> completed 首次状态流转）→ false；
    // 2. 显式传入 mode='reallocate'（来自已 completed 采购单 PUT /:id 或 POST /:id/allocate）→ true；
    // 3. 未传 mode（如直接调用服务）→ 任一明细已有非零分摊额，或 command_idempotency 中已有已结算标记 → true。
    const hasPreviousBaseApplied =
      options.mode === 'initial'
        ? false
        : options.mode === 'reallocate'
          ? true
          : hasStoredFreightOrTariff || (await this._hasPersistedSettledMarker(poId));

    let allocations;

    if (po.allocation_method === 'by_value') {
      // --- 按已收货金额比例分摊 ---
      const totalValue = items.reduce(
        (sum, item) => sum + (Number(item.unit_cost) || 0) * getReceivedAllocationQty(item),
        0
      );

      if (totalValue === 0) {
        // 回退到按件数分摊
        allocations = this._allocateByQuantity(items, shippingCost, tariffCost);
      } else {
        // 以"分"为单位做最大余额法分配，保证
        // Σ(单件 allocated_freight × received_qty) == shippingCost、
        // Σ(单件 allocated_tariff × received_qty) == tariffCost 精确成立
        // （列语义是单件运费/关税，写入前换算到单件粒度——审查 B2）
        const freightByItem = distributePerUnitByValue(items, shippingCost);
        const tariffByItem = distributePerUnitByValue(items, tariffCost);
        allocations = items.map((item) => ({
          id: item.id,
          allocated_freight: freightByItem.get(item.id) || 0,
          allocated_tariff: tariffByItem.get(item.id) || 0,
        }));
      }
    } else {
      // --- 按件数平均分摊 (默认) ---
      allocations = this._allocateByQuantity(items, shippingCost, tariffCost);
    }

    // 记录本次分摊前各明细已有的分摊额（来自上一次分摊运行），
    // 用于下方 MAC 重算时反解出"未含本次 PO 入库"的存量均价
    const previousAllocations = items.map((item) => ({
      id: item.id,
      variant_id: item.variant_id,
      unit_cost: Number(item.unit_cost) || 0,
      allocated_freight: Number(item.allocated_freight) || 0,
      allocated_tariff: Number(item.allocated_tariff) || 0,
      receivedQty: getReceivedAllocationQty(item),
    }));

    const allocationById = new Map(allocations.map((allocation) => [allocation.id, allocation]));
    const macInputsByVariant = new Map();
    for (const item of items) {
      if (!item.variant_id) continue;
      const itemQty = getReceivedAllocationQty(item);
      if (itemQty <= 0) continue;

      const allocation = allocationById.get(item.id) || {};
      const unitCost = Number(item.unit_cost) || 0;
      const perUnitFreight = Number(allocation.allocated_freight) || 0;
      const perUnitTariff = Number(allocation.allocated_tariff) || 0;
      const itemTotalLandedCost = (unitCost + perUnitFreight + perUnitTariff) * itemQty;

      const existing = macInputsByVariant.get(item.variant_id) || {
        quantity: 0,
        totalCost: 0,
      };
      existing.quantity += itemQty;
      existing.totalCost += itemTotalLandedCost;
      macInputsByVariant.set(item.variant_id, existing);
    }

    // 按变体原子组构建写入语句：同一变体的明细 allocated_freight/tariff 与
    // product_variants.cost_price 始终落在同一 D1 batch 内，既消除 >50 变体超
    // 100 语句上限死卡，又防止跨块拆分单个变体的分摊与 MAC 更新。
    const macTimestamp = Date.now();
    // 汇总每个变体此前已计入 cost_price 的完整落地成本（含 unit_cost + 上次分摊额）：
    // 只要本采购单存在历史分摊（hasPreviousBaseApplied），所有已收货明细的 unit_cost 都已
    // 在上次运行中计入 MAC——即使某行因运费极小恰好分得 0 也必须纳入反解，防止重分摊漏扣
    // unit_cost * receivedQty 导致 MAC 虚高。
    const previousCostByVariant = new Map();
    if (hasPreviousBaseApplied) {
      for (const prev of previousAllocations) {
        if (!prev.variant_id || prev.receivedQty <= 0) continue;
        const prevCost =
          (prev.unit_cost + prev.allocated_freight + prev.allocated_tariff) * prev.receivedQty;
        if (prevCost <= 0) continue;
        previousCostByVariant.set(
          prev.variant_id,
          (previousCostByVariant.get(prev.variant_id) || 0) + prevCost
        );
      }
    }

    const buildItemAllocationStatement = (allocation) =>
      this.db
        .prepare(
          `
          UPDATE purchase_order_items SET allocated_freight = ?, allocated_tariff = ? WHERE id = ?
        `
        )
        .bind(allocation.allocated_freight, allocation.allocated_tariff, allocation.id);

    const buildVariantMacStatement = (variantId, input) => {
      const safeArrivedQty = Math.max(0, Number(input.quantity) || 0);
      const totalCost = Number(input.totalCost || 0);
      const previousTotalCost = previousCostByVariant.get(variantId) || 0;
      const denominator = safeArrivedQty;
      if (denominator <= 0 && totalCost <= 0) return null;

      // P0-4 & C-M4：MAC 重算单语句原子更新；对可空 cost_price / stock_quantity 全量补
      // COALESCE(..., 0)，避免 SQLite 标量 MAX(NULL, 0) 返回 NULL 覆盖丢弃变体成本价。
      return this.db
        .prepare(
          `UPDATE product_variants
           SET cost_price = (
                 (
                   CASE
                     WHEN MAX(COALESCE(stock_quantity, 0) - ?, 0) > 0 AND ? > 0
                       THEN MAX(
                         0,
                         (COALESCE(cost_price, 0) * MAX(COALESCE(stock_quantity, 0), ?) - ?) /
                           MAX(COALESCE(stock_quantity, 0) - ?, 0)
                       )
                     ELSE MAX(COALESCE(cost_price, 0), 0)
                   END
                 ) * MAX(COALESCE(stock_quantity, 0) - ?, 0) + ?
               ) / MAX(COALESCE(stock_quantity, 0), ?),
               updated_at = ?
           WHERE id = ?`
        )
        .bind(
          safeArrivedQty,
          previousTotalCost,
          safeArrivedQty,
          previousTotalCost,
          safeArrivedQty,
          safeArrivedQty,
          totalCost,
          safeArrivedQty,
          macTimestamp,
          variantId
        );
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

    const totalWriteStatements = statementGroups.reduce(
      (sum, group) => sum + group.statements.length,
      0
    );

    // 3. 按变体原子组提交（<= 100 语句单 batch 原子完成；> 50 变体按变体边界安全分块）
    const committedVariantIds = [];
    let executedBatchCount = 0;
    if (totalWriteStatements > 0) {
      let chunk = [];
      let chunkVariantIds = [];
      const flushChunk = async () => {
        if (chunk.length === 0) return;
        await this.db.batch(chunk);
        executedBatchCount += 1;
        if (chunkVariantIds.length > 0) {
          committedVariantIds.push(...chunkVariantIds);
        }
        chunk = [];
        chunkVariantIds = [];
      };

      try {
        for (const group of statementGroups) {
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
      } catch (error) {
        // 多块场景下若后续块失败，先补刷已提交块涉及变体的商品投影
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
        throw error;
      }

      // 全量分摊提交成功后落盘持久化已结算标记（跨 Worker 幂等，兼容精简测试库）
      const markerStmt = this._buildSettledMarkerStatement(poId, macTimestamp);
      if (markerStmt) {
        try {
          if (typeof markerStmt.run === 'function') {
            await markerStmt.run();
          } else {
            await this.db.batch([markerStmt]);
          }
        } catch (markerError) {
          const msg = String(markerError?.message || markerError || '').toLowerCase();
          if (!msg.includes('no such table') && !msg.includes('unexpected sql')) {
            console.error(
              '[CostAllocationService] persist settled marker failed:',
              markerError
            );
          }
        }
      }
    }

    const affectedVariantIds = [...macInputsByVariant.keys()].filter(Boolean);
    const affectedProductIds = [
      ...new Set(items.map((item) => item?.product_id).filter(Boolean)),
    ];
    if (affectedVariantIds.length > 0 && this.productProjectionRefreshService) {
      await this.productProjectionRefreshService.refreshByVariantIds(affectedVariantIds);
    }

    return {
      allocated: executedBatchCount > 0,
      variantIds: affectedVariantIds,
      productIds: affectedProductIds,
    };
  }

  /**
   * 按件数分摊（最大余额法，单件粒度）
   *
   * 权重是每明细的已收货件数（不是明细条数）：1 条 qty=10 与 1 条 qty=1
   * 的运费必须按 10:1 而非 1:1 分配，否则 Σ(单件 × 数量) 会放大/缩小总额
   * （审查 B2）。Σ(单件 allocated_freight × received_qty) 与运费总额精确相等。
   */
  _allocateByQuantity(items, shippingCost, tariffCost) {
    const zero = () => items.map((item) => ({ id: item.id, allocated_freight: 0, allocated_tariff: 0 }));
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
