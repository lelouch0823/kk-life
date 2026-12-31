/**
 * 海外买手店动态采购意见卡 — 内部确定性补货基线纯算法
 *
 * 严格保持 shared/utils 纯净性：仅允许依赖同目录纯工具模块（inventory-gap / purchase-order-constraints），
 * 不调用大模型、不访问 IO、不使用随机数；同输入必得同输出（month 由调用方显式注入）。
 *
 * 核心防双扣设计：
 * - 现货/预留/在途/未满足订单需求缺口复用 inventory-gap.js 的 B1 口径；
 * - 动销水位净补充与订单未满足净缺口取较大值 `max(velocityNeed, orderNetGap)` 而非相加，避免同一批需求重复计算；
 * - 建议量 > 0 时按变体 MOQ / 步长 / 箱规对齐。
 */

import { computeInventoryGap } from './inventory-gap.js';
import { getSuggestedOrderQuantity } from './purchase-order-constraints.js';

function nonNegNumber(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

function nonNegInt(value, fallback = 0) {
  return Math.floor(nonNegNumber(value, fallback));
}

function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.floor(n);
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

const ALL_ONE = Object.freeze({
  1: 1.0,
  2: 1.0,
  3: 1.0,
  4: 1.0,
  5: 1.0,
  6: 1.0,
  7: 1.0,
  8: 1.0,
  9: 1.0,
  10: 1.0,
  11: 1.0,
  12: 1.0,
});

export const SEASONAL_CATEGORY_PROFILES = Object.freeze({
  light_summer: Object.freeze({
    months: Object.freeze({
      1: 0.72,
      2: 0.75,
      3: 0.85,
      4: 1.0,
      5: 1.15,
      6: 1.3,
      7: 1.35,
      8: 1.28,
      9: 1.05,
      10: 0.85,
      11: 0.75,
      12: 0.72,
    }),
    label: '轻薄夏季品类',
    keywords: Object.freeze([
      '短袖',
      '半袖',
      't恤',
      't-shirt',
      '连衣裙',
      '短裙',
      '短裤',
      'shorts',
      'dress',
      '凉鞋',
      'sandal',
      '亚麻',
      'linen',
      '夏装',
      'ワンピース',
      'サンダル',
      'リネン',
      'sandale',
    ]),
    factors: Object.freeze({
      1: 0.72,
      2: 0.75,
      3: 0.85,
      4: 1.0,
      5: 1.15,
      6: 1.3,
      7: 1.35,
      8: 1.28,
      9: 1.05,
      10: 0.85,
      11: 0.75,
      12: 0.72,
    }),
  }),
  warm_winter: Object.freeze({
    months: Object.freeze({
      1: 1.35,
      2: 1.3,
      3: 1.05,
      4: 0.9,
      5: 0.8,
      6: 0.7,
      7: 0.65,
      8: 0.68,
      9: 0.88,
      10: 1.08,
      11: 1.28,
      12: 1.38,
    }),
    label: '保暖冬季品类',
    keywords: Object.freeze([
      '羽绒',
      '大衣',
      '外套',
      '夹克',
      '毛衣',
      '针织',
      '羊毛',
      '卫衣',
      '围巾',
      '手套',
      '棉服',
      'puffer',
      'down',
      'coat',
      'jacket',
      'wool',
      'sweater',
      'knit',
      'cardigan',
      'hoodie',
      'scarf',
      'boots',
      'ニット',
      'コート',
      'ダウン',
      'ブーツ',
      'manteau',
      'laine',
      'botte',
    ]),
    factors: Object.freeze({
      1: 1.35,
      2: 1.3,
      3: 1.05,
      4: 0.9,
      5: 0.8,
      6: 0.7,
      7: 0.65,
      8: 0.68,
      9: 0.88,
      10: 1.08,
      11: 1.28,
      12: 1.38,
    }),
  }),
  fragrance_gifting: Object.freeze({
    months: Object.freeze({
      1: 1.05,
      2: 1.0,
      3: 0.95,
      4: 0.95,
      5: 1.0,
      6: 0.95,
      7: 0.95,
      8: 0.95,
      9: 1.0,
      10: 1.05,
      11: 1.2,
      12: 1.25,
    }),
    label: '香氛礼赠品类',
    keywords: Object.freeze([
      '香水',
      '香氛',
      '蜡烛',
      '扩香',
      'parfum',
      'perfume',
      'fragrance',
      'scent',
      'candle',
      'eau de',
      'フレグランス',
    ]),
    factors: Object.freeze({
      1: 1.05,
      2: 1.0,
      3: 0.95,
      4: 0.95,
      5: 1.0,
      6: 0.95,
      7: 0.95,
      8: 0.95,
      9: 1.0,
      10: 1.05,
      11: 1.2,
      12: 1.25,
    }),
  }),
  all_season: Object.freeze({
    label: '四季常青品类',
    keywords: Object.freeze([]),
    months: ALL_ONE,
    factors: ALL_ONE,
  }),
});

/**
 * 解析品类季节属性与指定月份的气候/季节调节系数。
 */
export function resolveSeasonalityProfile({
  month = 1,
  category = '',
  name = '',
  brand = '',
} = {}) {
  const m = Number(month);
  const safeMonth = Number.isInteger(m) && m >= 1 && m <= 12 ? m : 1;
  const haystack = `${category || ''} ${name || ''} ${brand || ''}`.toLowerCase();

  for (const groupKey of ['light_summer', 'warm_winter', 'fragrance_gifting']) {
    const profile = SEASONAL_CATEGORY_PROFILES[groupKey];
    const matchedKeyword = profile.keywords.find((kw) => haystack.includes(kw.toLowerCase()));
    if (matchedKeyword) {
      const monthMap = profile.months || profile.factors;
      const rawFactor = Number(monthMap[safeMonth]) || 1;
      return {
        month: safeMonth,
        categoryGroup: groupKey,
        label: profile.label,
        factor: Math.min(1.6, Math.max(0.5, rawFactor)),
        matchedKeyword,
        source: 'category_match',
      };
    }
  }

  const fallback = SEASONAL_CATEGORY_PROFILES.all_season;
  return {
    month: safeMonth,
    categoryGroup: 'all_season',
    label: fallback.label,
    factor: 1.0,
    matchedKeyword: null,
    source: 'default',
  };
}

/**
 * 计算内部确定性补货基线与完整可解释拆解。
 */
export function computeProcurementBaseline(input = {}) {
  const onHand = nonNegInt(input.onHand);
  const reserved = nonNegInt(input.reserved);
  const inTransitQty = nonNegInt(input.inTransitQty);
  const totalDemand = nonNegInt(input.totalDemand);

  const gap = computeInventoryGap({
    onHand,
    reserved,
    totalDemand,
    inTransitQty,
  });

  const sold30dGlobal = nonNegInt(input.sold30dGlobal);
  const sold60dGlobal = nonNegInt(input.sold60dGlobal);
  const hasStore30 = input.sold30dStore !== null && input.sold30dStore !== undefined;
  const hasStore60 = input.sold60dStore !== null && input.sold60dStore !== undefined;
  const hasStoreSales = hasStore30 || hasStore60;
  const sold30dStore = hasStoreSales ? nonNegInt(input.sold30dStore) : null;
  const sold60dStore = hasStoreSales ? nonNegInt(input.sold60dStore) : null;

  // 前置期上限与采购配置统一为 365 天（functions/services/_shared/procurement-settings.js LEAD_TIME_MAX_DAYS）
  const leadTimeDays = Math.min(365, positiveInt(input.leadTimeDays, 7));
  const baseTargetCoverageDays = Math.min(180, positiveInt(input.targetCoverageDays, 21));

  const moq = positiveInt(input.moq, 1);
  const orderStep = positiveInt(input.orderStep, 1);
  const packSize = positiveInt(input.packSize, 1);

  const seasonality = resolveSeasonalityProfile({
    month: input.month,
    category: input.category,
    name: input.name,
    brand: input.brand,
  });
  const factor = seasonality.factor;

  const daily30Global = sold30dGlobal / 30;
  const daily60Global = sold60dGlobal / 60;
  const globalDaily = daily30Global * 0.65 + daily60Global * 0.35;

  let blendedDaily = globalDaily;
  let weightGlobal = 1.0;
  let weightStore = 0;
  if (hasStoreSales) {
    const storeDaily = (sold30dStore / 30) * 0.65 + (sold60dStore / 60) * 0.35;
    weightGlobal = 0.4;
    weightStore = 0.6;
    blendedDaily = globalDaily * weightGlobal + storeDaily * weightStore;
  }

  const effectiveCoverageDaysRaw = baseTargetCoverageDays * factor;
  const effectiveCoverageDays = round4(effectiveCoverageDaysRaw);
  const safetyBufferDays = leadTimeDays;

  const effectiveSupply = gap.available + inTransitQty;
  const targetStockQty = Math.ceil(blendedDaily * effectiveCoverageDaysRaw);
  // 动销水位净补充 = max(ceil(目标水位需求 - 有效供给), 0)，使用未提前取整的目标值减少取整误差
  const velocityReplenishmentNeed = Math.max(
    Math.ceil(blendedDaily * effectiveCoverageDaysRaw - effectiveSupply),
    0
  );
  const safetyStock = Math.ceil(blendedDaily * safetyBufferDays * factor);

  // 防双扣：订单未满足净缺口（netShortage）与动销水位净补充取较大值而非相加
  const orderNetGap = gap.netShortage;
  const rawBaselineQty = Math.max(velocityReplenishmentNeed, orderNetGap);
  const dominantDriver =
    rawBaselineQty === 0
      ? 'none'
      : velocityReplenishmentNeed >= orderNetGap
        ? 'velocity'
        : 'order_gap';
  const suggestedBaselineQty =
    rawBaselineQty > 0
      ? getSuggestedOrderQuantity(rawBaselineQty, { moq, orderStep, packSize })
      : 0;

  const currentCoverageDays =
    blendedDaily > 0 ? Math.round((gap.available / blendedDaily) * 10) / 10 : null;

  const formulaNotes = [
    `日销混合：近30天动销 ${sold30dGlobal} 件与近60天动销 ${sold60dGlobal} 件按 0.65/0.35 加权${hasStoreSales ? `，门店（30天 ${sold30dStore} 件 / 60天 ${sold60dStore} 件）与全站按 0.6/0.4 合成综合日销` : ''}，综合日销 ${round4(blendedDaily).toFixed(2)} 件/天`,
    `季节气候调节：${seasonality.label}（${seasonality.month} 月系数 ${factor}${seasonality.matchedKeyword ? `，命中「${seasonality.matchedKeyword}」` : '，默认四季系数'}），目标覆盖 ${baseTargetCoverageDays} 天调整为有效 ${effectiveCoverageDays.toFixed(2)} 天`,
    `动销水位目标库存 ${targetStockQty} 件，扣除当前可用现货 ${gap.available} 件与在途采购 ${inTransitQty} 件后，净补充需求 ${velocityReplenishmentNeed} 件`,
    `未满足订单净缺口 ${orderNetGap} 件（需求 ${totalDemand} - 在手 ${onHand} - 在途 ${inTransitQty}），与动销净补充取较大值防双扣，得原始基线 ${rawBaselineQty} 件（主导因子：${dominantDriver === 'velocity' ? '动销补货' : dominantDriver === 'order_gap' ? '订单缺口' : '无缺口'}）`,
    suggestedBaselineQty == null
      ? `安全库存按 ${safetyBufferDays} 天前置期缓冲 × 季节系数计算为 ${safetyStock} 件；约束无解（MOQ/步长/箱规无整数倍交集），需人工调整约束（当前 MOQ ${moq} / 步长 ${orderStep} / 箱规 ${packSize}）`
      : `安全库存按 ${safetyBufferDays} 天前置期缓冲 × 季节系数计算为 ${safetyStock} 件；建议量对齐 MOQ ${moq} / 步长 ${orderStep} / 箱规 ${packSize} 后为 ${suggestedBaselineQty} 件`,
  ];

  return {
    baselineQty: suggestedBaselineQty,
    rawBaselineQty,
    safetyStock,
    targetCoverageDays: effectiveCoverageDays,
    baseTargetCoverageDays,
    currentCoverageDays,
    leadTimeDays,
    safetyBufferDays,
    dominantDriver,
    onHand,
    reserved,
    available: gap.available,
    inTransitQty,
    totalDemand,
    grossShortage: gap.grossShortage,
    netShortage: gap.netShortage,
    shortage: gap.shortage,
    effectiveSupply,
    seasonality,
    sales: {
      sold30dGlobal,
      sold60dGlobal,
      sold30dStore,
      sold60dStore,
      dailySales30Global: round4(daily30Global),
      dailySales60Global: round4(daily60Global),
      dailySales30Store: sold30dStore !== null ? round4(sold30dStore / 30) : null,
      dailySales60Store: sold60dStore !== null ? round4(sold60dStore / 60) : null,
      blendedDailySales: round4(blendedDaily),
    },
    breakdown: {
      formulaNotes,
      components: {
        velocityReplenishmentNeed,
        orderNetGap,
        targetStockQty,
        safetyStock,
        rawBaselineQty,
        suggestedBaselineQty,
        effectiveSupply,
      },
      constraints: {
        moq,
        orderStep,
        packSize,
        feasible: suggestedBaselineQty !== null,
      },
      blendWeights: { weightGlobal, weightStore },
    },
  };
}
