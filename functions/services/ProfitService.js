/**
 * 利润核算服务 (Profit Service · ORD-05)
 * ======================================
 *
 * 基于采购成本计算订单利润：
 * - 单订单利润明细：按行精确计算（已扣减取消量与非取消退货量，整数分精度）；
 * - 全局/多门店利润统计、商品利润排行、利润日趋势：全量下推至 `ProfitRepository` SQL 聚合，
 *   彻底废除 10,000 行内存拉全表的静默截断，与 `OrderStatsRepository` 共用唯一 SQL 真源。
 *
 * @module services/ProfitService
 */

import { ProfitRepository } from '../repositories/ProfitRepository.js';
import { addMoney, multiplyMoney, roundMoney, subtractMoney } from '../../shared/utils/money.js';

export class ProfitService {
  /**
   * @param {D1Database} db
   * @param {Object} deps - 依赖注入
   * @param {ProfitRepository} [deps.profitRepo]
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.profitRepo = deps.profitRepo || new ProfitRepository(db);
  }

  /**
   * 计算单个订单的利润
   * @param {string} orderId
   */
  async calculateOrderProfit(orderId) {
    const lines = await this.profitRepo.findOrderLinesForProfit(orderId);
    return this._aggregateLinesProfit(lines);
  }

  /**
   * 批量计算多个订单的利润汇总（ORD-05：全量 SQL 下推，无 10,000 行截断）
   */
  async calculateProfitSummary(filters = {}) {
    if (typeof this.profitRepo.getProfitSummarySql === 'function') {
      const summary = await this.profitRepo.getProfitSummarySql(filters);
      return {
        totalRevenue: summary.totalRevenue,
        totalCost: summary.totalCost,
        totalProfit: summary.totalProfit,
        margin: summary.margin,
        orderCount: summary.orderCount,
        costCompleteOrderCount: summary.costCompleteOrderCount,
      };
    }

    const results = await this.profitRepo.findOrderLinesForProfitSummary(filters);
    const orderMap = new Map();
    for (const row of results) {
      if (!orderMap.has(row.order_id)) orderMap.set(row.order_id, []);
      orderMap.get(row.order_id).push(row);
    }

    let totalRevenue = 0;
    let totalCost = 0;
    let costCompleteOrders = 0;

    for (const [, orderLines] of orderMap) {
      const orderProfit = this._aggregateLinesProfit(orderLines);
      totalRevenue = addMoney(totalRevenue, orderProfit.revenue);
      totalCost = addMoney(totalCost, orderProfit.cost);
      if (orderProfit.costComplete) costCompleteOrders++;
    }

    const totalProfit = subtractMoney(totalRevenue, totalCost);
    return {
      totalRevenue,
      totalCost,
      totalProfit,
      margin: totalRevenue > 0 ? Math.round((totalProfit / totalRevenue) * 10000) / 100 : null,
      orderCount: orderMap.size,
      costCompleteOrderCount: costCompleteOrders,
    };
  }

  /**
   * 按商品维度统计利润（ORD-05：全量 SQL 下推，无 10,000 行截断）
   */
  async getProfitByProduct(limit = 10, filters = {}) {
    if (typeof this.profitRepo.getProfitByProductSql === 'function') {
      return this.profitRepo.getProfitByProductSql(limit, filters);
    }

    const results = await this.profitRepo.findOrderLinesForProfitByProduct(filters);
    const productMap = new Map();
    for (const row of results) {
      const key = row.product_name || '未知商品';
      if (!productMap.has(key)) {
        productMap.set(key, { productName: key, revenue: 0, cost: 0, orderLineCount: 0 });
      }
      const entry = productMap.get(key);
      const qty = this._resolveNetQty(row);
      const unitPrice = this._resolveUnitPrice(row);
      const unitCost = this._resolveUnitCost(row);

      entry.revenue = addMoney(entry.revenue, multiplyMoney(unitPrice, qty));
      if (unitCost !== null) {
        entry.cost = addMoney(entry.cost, multiplyMoney(unitCost, qty));
      }
      entry.orderLineCount++;
    }

    return [...productMap.values()]
      .map((entry) => {
        const profit = subtractMoney(entry.revenue, entry.cost);
        return {
          productName: entry.productName,
          revenue: roundMoney(entry.revenue),
          cost: roundMoney(entry.cost),
          profit,
          margin:
            entry.revenue > 0 ? Math.round((profit / entry.revenue) * 10000) / 100 : null,
          orderCount: entry.orderLineCount,
        };
      })
      .sort((a, b) => b.profit - a.profit)
      .slice(0, limit);
  }

  /**
   * 利润趋势（按日，ORD-05：全量 SQL 下推，无 10,000 行截断）
   */
  async getProfitTrend(startTimestamp, options = {}) {
    if (typeof this.profitRepo.getProfitTrendSql === 'function') {
      return this.profitRepo.getProfitTrendSql(startTimestamp, options);
    }

    const results = await this.profitRepo.findOrderLinesForProfitTrend(startTimestamp, options);
    const dateMap = new Map();
    for (const row of results) {
      const date = row.date;
      if (!dateMap.has(date)) {
        dateMap.set(date, { date, revenue: 0, cost: 0 });
      }
      const entry = dateMap.get(date);
      const qty = this._resolveNetQty(row);
      const unitPrice = this._resolveUnitPrice(row);
      const unitCost = this._resolveUnitCost(row);

      entry.revenue = addMoney(entry.revenue, multiplyMoney(unitPrice, qty));
      if (unitCost !== null) {
        entry.cost = addMoney(entry.cost, multiplyMoney(unitCost, qty));
      }
    }

    return [...dateMap.values()]
      .map((entry) => ({
        date: entry.date,
        revenue: roundMoney(entry.revenue),
        cost: roundMoney(entry.cost),
        profit: subtractMoney(entry.revenue, entry.cost),
      }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  // ============ 私有方法 ============

  _resolveNetQty(row) {
    return Math.max(
      (Number(row.ordered_qty) || 0) -
        (Number(row.cancelled_qty) || 0) -
        (Number(row.returned_qty) || 0),
      0
    );
  }

  _resolveUnitPrice(row) {
    return Number(row.variant_price) || 0;
  }

  _resolveUnitCost(row) {
    const poUnitCost = Number(row.po_unit_cost) || 0;
    const poFreight = Number(row.po_freight) || 0;
    const poTariff = Number(row.po_tariff) || 0;
    const poTotal = addMoney(poUnitCost, poFreight, poTariff);
    if (poTotal > 0) return poTotal;

    const variantCost = Number(row.variant_cost_price);
    if (Number.isFinite(variantCost) && variantCost > 0) return roundMoney(variantCost);

    return null;
  }

  _aggregateLinesProfit(lines) {
    let totalRevenue = 0;
    let totalCost = 0;
    let allHaveCost = true;
    const lineProfits = [];

    for (const line of lines) {
      const qty = this._resolveNetQty(line);
      const unitPrice = this._resolveUnitPrice(line);
      const unitCost = this._resolveUnitCost(line);
      const revenue = multiplyMoney(unitPrice, qty);
      const cost = unitCost !== null ? multiplyMoney(unitCost, qty) : 0;
      const profit = subtractMoney(revenue, cost);

      let costSource = 'missing';
      if (
        Number(line.po_unit_cost) > 0 ||
        Number(line.po_freight) > 0 ||
        Number(line.po_tariff) > 0
      ) {
        costSource = 'po';
      } else if (Number(line.variant_cost_price) > 0) {
        costSource = 'variant';
      }

      if (unitCost === null) allHaveCost = false;

      lineProfits.push({
        orderLineId: line.order_line_id,
        productName: line.snapshot_name || '',
        quantity: qty,
        unitPrice: unitPrice > 0 ? roundMoney(unitPrice) : null,
        unitCost,
        revenue,
        cost,
        profit,
        margin: revenue > 0 ? Math.round((profit / revenue) * 10000) / 100 : null,
        costSource,
      });

      totalRevenue = addMoney(totalRevenue, revenue);
      totalCost = addMoney(totalCost, cost);
    }

    const totalProfit = subtractMoney(totalRevenue, totalCost);
    return {
      revenue: roundMoney(totalRevenue),
      cost: roundMoney(totalCost),
      profit: totalProfit,
      margin: totalRevenue > 0 ? Math.round((totalProfit / totalRevenue) * 10000) / 100 : null,
      costComplete: allHaveCost,
      lines: lineProfits,
    };
  }
}
