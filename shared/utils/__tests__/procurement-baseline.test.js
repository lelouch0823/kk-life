import { describe, expect, it } from 'vitest';
import {
  SEASONAL_CATEGORY_PROFILES,
  computeProcurementBaseline,
  resolveSeasonalityProfile,
} from '../procurement-baseline.js';

describe('procurement-baseline seasonality profile', () => {
  it('matches seasonal keywords deterministically and falls back to 1.0 for unknown categories', () => {
    const winter = resolveSeasonalityProfile({ month: 12, category: '女装外套', name: '羊毛大衣' });
    expect(winter.categoryGroup).toBe('warm_winter');
    expect(winter.factor).toBe(1.38);

    const summer = resolveSeasonalityProfile({ month: 7, category: '连衣裙', name: '亚麻连衣裙' });
    expect(summer.categoryGroup).toBe('light_summer');
    expect(summer.factor).toBe(1.35);

    const allSeason = resolveSeasonalityProfile({
      month: 6,
      category: '手袋配饰',
      name: '牛皮托特包',
    });
    expect(allSeason.categoryGroup).toBe('all_season');
    expect(allSeason.factor).toBe(1.0);
    expect(allSeason.matchedKeyword).toBeNull();

    // 月份越界保护
    const badMonth = resolveSeasonalityProfile({ month: 13, category: '手袋' });
    expect(badMonth.month).toBe(1);
  });
});

describe('computeProcurementBaseline deterministic math', () => {
  it('computes 30/60 blended velocity, winter factor, safety stock and MOQ-aligned baseline exactly', () => {
    const res = computeProcurementBaseline({
      onHand: 10,
      reserved: 4,
      inTransitQty: 3,
      totalDemand: 15,
      sold30dGlobal: 60,
      sold60dGlobal: 90,
      month: 12,
      category: '外套',
      leadTimeDays: 7,
      targetCoverageDays: 21,
      moq: 5,
      orderStep: 5,
      packSize: 5,
    });

    expect(res.available).toBe(6); // 10 - 4
    expect(res.shortage).toBe(2); // max(15 - 10 - 3, 0)
    expect(res.effectiveSupply).toBe(9); // available 6 + inTransit 3
    // globalDaily = (60/30)*0.65 + (90/60)*0.35 = 1.3 + 0.525 = 1.825
    expect(res.sales.blendedDailySales).toBe(1.825);
    expect(res.seasonality.factor).toBe(1.38);
    expect(res.targetCoverageDays).toBe(28.98); // 21 * 1.38
    expect(res.breakdown.components.targetStockQty).toBe(53); // ceil(52.8885)
    // velocityNeed = ceil(52.8885 - 9) = 44
    expect(res.breakdown.components.velocityReplenishmentNeed).toBe(44);
    expect(res.rawBaselineQty).toBe(44);
    expect(res.dominantDriver).toBe('velocity');
    expect(res.baselineQty).toBe(45); // MOQ 5 箱规 5 对齐
    // safetyStock = ceil(1.825 * 7 * 1.38) = ceil(17.6295) = 18
    expect(res.safetyStock).toBe(18);
    // currentCoverageDays = round(6 / 1.825 * 10) / 10 = 3.3
    expect(res.currentCoverageDays).toBe(3.3);
    expect(res.breakdown.formulaNotes.length).toBeGreaterThanOrEqual(4);
  });

  it('blends store velocity at 0.6 store / 0.4 global weight when store context is present', () => {
    const res = computeProcurementBaseline({
      onHand: 0,
      reserved: 0,
      inTransitQty: 0,
      totalDemand: 0,
      sold30dGlobal: 0,
      sold60dGlobal: 0,
      sold30dStore: 30, // storeDaily30 = 1
      sold60dStore: 60, // storeDaily60 = 1 → storeDaily = 1
      hasStoreContext: true,
      month: 6,
      category: '手袋',
      leadTimeDays: 7,
      targetCoverageDays: 21,
    });
    // blendedDaily = 0 * 0.4 + 1 * 0.6 = 0.6
    expect(res.sales.blendedDailySales).toBe(0.6);
    // target = 0.6 * 21 = 12.6 → ceil = 13
    expect(res.baselineQty).toBe(13);
    // safetyStock = ceil(0.6 * 7) = ceil(4.2) = 5
    expect(res.safetyStock).toBe(5);
    expect(res.currentCoverageDays).toBe(0);
  });

  it('uses max(velocityNeed, orderNetGap) instead of sum to prevent demand double counting', () => {
    const res = computeProcurementBaseline({
      onHand: 2,
      reserved: 0,
      inTransitQty: 0,
      totalDemand: 40,
      sold30dGlobal: 30, // daily30 = 1
      sold60dGlobal: 60, // daily60 = 1 → globalDaily = 1
      month: 4,
      category: '基础T恤以外的四季品',
      leadTimeDays: 7,
      targetCoverageDays: 21,
    });
    // velocityNeed = ceil(1*21 - 2) = 19，orderNetGap = 40 - 2 = 38 → max = 38（绝不相加为 57）
    expect(res.breakdown.components.velocityReplenishmentNeed).toBe(19);
    expect(res.breakdown.components.orderNetGap).toBe(38);
    expect(res.rawBaselineQty).toBe(38);
    expect(res.dominantDriver).toBe('order_gap');
    expect(res.baselineQty).toBe(38);
  });

  it('handles zero velocity and no demand with currentCoverageDays = null and baselineQty = 0', () => {
    const res = computeProcurementBaseline({
      onHand: 5,
      reserved: 0,
      inTransitQty: 0,
      totalDemand: 0,
      sold30dGlobal: 0,
      sold60dGlobal: 0,
      month: 3,
      category: '手袋',
    });
    expect(res.currentCoverageDays).toBeNull();
    expect(res.baselineQty).toBe(0);
    expect(res.rawBaselineQty).toBe(0);
    expect(res.safetyStock).toBe(0);
    expect(res.dominantDriver).toBe('none');
    expect(Number.isFinite(JSON.parse(JSON.stringify(res)).baselineQty)).toBe(true);
  });

  it('exposes frozen months profiles and blends store sales passed without explicit flag', () => {
    for (const group of Object.values(SEASONAL_CATEGORY_PROFILES)) {
      expect(Object.isFrozen(group.months)).toBe(true);
      expect(Object.keys(group.months)).toHaveLength(12);
      for (const v of Object.values(group.months)) {
        expect(v).toBeGreaterThanOrEqual(0.5);
        expect(v).toBeLessThanOrEqual(1.6);
      }
    }

    const blended = computeProcurementBaseline({
      onHand: 0,
      reserved: 0,
      inTransitQty: 0,
      totalDemand: 0,
      sold30dGlobal: 0,
      sold60dGlobal: 0,
      sold30dStore: 30,
      sold60dStore: 60,
      month: 6,
      category: '手袋',
    });
    expect(blended.sales.blendedDailySales).toBe(0.6);
    expect(blended.breakdown.blendWeights).toEqual({ weightGlobal: 0.4, weightStore: 0.6 });
  });

  it('caps leadTimeDays at 365 aligned with procurement settings', () => {
    expect(computeProcurementBaseline({ leadTimeDays: 180 }).leadTimeDays).toBe(180);
    expect(computeProcurementBaseline({ leadTimeDays: 500 }).leadTimeDays).toBe(365);
  });

  it('keeps baselineQty null with constraints.feasible=false and no "null" text when MOQ/step/pack infeasible', () => {
    // x = 3 + 2k 且 x % 4 == 0 无解（gcd(2,4)=2 不整除 moq=3）
    const infeasible = computeProcurementBaseline({
      onHand: 0,
      totalDemand: 10,
      sold30dGlobal: 30,
      sold60dGlobal: 60,
      moq: 3,
      orderStep: 2,
      packSize: 4,
    });
    expect(infeasible.baselineQty).toBeNull();
    expect(infeasible.breakdown.components.suggestedBaselineQty).toBeNull();
    expect(infeasible.breakdown.constraints).toEqual({
      moq: 3,
      orderStep: 2,
      packSize: 4,
      feasible: false,
    });
    const note5 = infeasible.breakdown.formulaNotes[4];
    expect(note5).toContain('约束无解');
    expect(note5).not.toContain('null');

    const feasible = computeProcurementBaseline({
      onHand: 0,
      totalDemand: 10,
      moq: 2,
      orderStep: 2,
      packSize: 2,
    });
    expect(feasible.baselineQty).toBe(10);
    expect(feasible.breakdown.constraints.feasible).toBe(true);
  });
});
