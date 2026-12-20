import {
  VariantUpstreamCodeRepository,
  toSalesUpstreamCodeDto,
} from '../../../../../repositories/VariantUpstreamCodeRepository.js';
import { findMatchedUpstreamCode } from '../../../../../../shared/utils/upstream-code-normalizer.js';
import { parseJsonArray, parseJsonObject } from '../../../../../api/utils/json.js';
import { chunkArray } from '../../../../../lib/db/batch.js';
import { loadVariantReplenishmentMap } from '../../_shared/variant-replenishment.js';

const COLOR_DIMENSION_NAMES = new Set(['color', 'colour', '颜色', '顏色', '色号']);
const SAFE_IN_CHUNK_SIZE = 80;

/**
 * 批量加载商品列表页的安全变体摘要（SKU 样例、颜色标签、可售/在途数量）
 * 严格遵循 D1 IN <= 90 分块上限，且绝不暴露成本/进价等内部运营字段
 */
export async function loadSalesProductSummaries(db, productIds = []) {
  const summaryMap = new Map();
  if (!db || !Array.isArray(productIds) || productIds.length === 0) {
    return summaryMap;
  }

  const allVariantRows = [];
  const dimensionNameMap = new Map();

  for (const chunk of chunkArray(productIds, SAFE_IN_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => '?').join(', ');
    try {
      const [variantsRes, dimsRes] = await Promise.all([
        db
          .prepare(
            `SELECT
               pv.id,
               pv.product_id,
               pv.sku,
               pv.price,
               pv.options_values,
               CASE
                 WHEN ib.variant_id IS NOT NULL THEN COALESCE(
                   ib.available,
                   MAX(COALESCE(ib.on_hand, 0) - COALESCE(ib.reserved, 0), 0)
                 )
                 ELSE COALESCE(pv.stock_quantity, 0)
               END AS available_quantity
             FROM product_variants pv
             LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
             WHERE pv.product_id IN (${placeholders})
               AND pv.status = 'active'`
          )
          .bind(...chunk)
          .all(),
        db
          .prepare(
            `SELECT id, product_id, name
             FROM product_dimensions
             WHERE product_id IN (${placeholders})
               AND (status IS NULL OR status != 'archived')`
          )
          .bind(...chunk)
          .all(),
      ]);

      for (const dim of dimsRes?.results || []) {
        dimensionNameMap.set(dim.id, String(dim.name || '').trim());
      }
      for (const row of variantsRes?.results || []) {
        allVariantRows.push(row);
      }
    } catch {
      // 极简 mock DB 或表缺失时优雅回退，不阻断主列表
      return summaryMap;
    }
  }

  if (allVariantRows.length === 0) {
    return summaryMap;
  }

  const replenishmentMap = await loadVariantReplenishmentMap(
    db,
    allVariantRows.map((v) => v.id)
  ).catch(() => new Map());

  for (const variant of allVariantRows) {
    const available = Math.max(0, Number(variant.available_quantity || 0));
    const replenishment = Number(
      replenishmentMap.get(variant.id)?.replenishment_quantity || 0
    );
    const options = parseJsonObject(variant.options_values, {});
    const specEntries = [];
    for (const [, rawVal] of Object.entries(options || {})) {
      const val = String(rawVal || '').trim();
      if (!val) continue;
      specEntries.push(val);
    }

    if (!summaryMap.has(variant.product_id)) {
      summaryMap.set(variant.product_id, {
        availableQuantity: 0,
        replenishmentQuantity: 0,
        variantCount: 0,
        inStockVariantCount: 0,
        price: null,
        sampleSku: '',
        fallbackSku: '',
        colorSwatches: [],
        activeVariantIds: new Set(),
        _colorSet: new Set(),
        _firstVariant: {
          id: variant.id,
          sku: variant.sku || '',
          availableQuantity: available,
          replenishmentQuantity: replenishment,
          specLabel: specEntries.join(' / '),
        },
      });
    }

    const entry = summaryMap.get(variant.product_id);
    entry.activeVariantIds.add(variant.id);
    const variantPrice = Number(variant.price);
    if (
      Number.isFinite(variantPrice) &&
      variantPrice > 0 &&
      (entry.price === null || variantPrice < entry.price)
    ) {
      entry.price = variantPrice;
    }
    entry.variantCount += 1;
    entry.availableQuantity += available;
    entry.replenishmentQuantity += replenishment;
    if (available > 0) {
      entry.inStockVariantCount += 1;
      if (!entry.sampleSku && variant.sku) {
        entry.sampleSku = variant.sku;
      }
    } else if (!entry.fallbackSku && variant.sku) {
      entry.fallbackSku = variant.sku;
    }

    for (const [rawKey, rawVal] of Object.entries(options || {})) {
      const val = String(rawVal || '').trim();
      if (!val) continue;
      const dimName = (dimensionNameMap.get(rawKey) || rawKey).toLowerCase();
      if (
        COLOR_DIMENSION_NAMES.has(dimName) &&
        !entry._colorSet.has(val) &&
        entry.colorSwatches.length < 4
      ) {
        entry._colorSet.add(val);
        entry.colorSwatches.push(val);
      }
    }
  }

  for (const entry of summaryMap.values()) {
    if (!entry.sampleSku && entry.fallbackSku) {
      entry.sampleSku = entry.fallbackSku;
    }
    entry.singleVariant = entry.variantCount === 1 ? entry._firstVariant : null;
    delete entry.fallbackSku;
    delete entry._firstVariant;
    delete entry._colorSet;
  }

  return summaryMap;
}

/**
 * 将基础 products 行批量组装为销售端白名单商品卡片 DTO
 * （选品列表、搜索结果、我的收藏列表共用同一口径）
 */
export async function buildSalesProductCards(db, rawItems = [], { search = '' } = {}) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return [];
  }

  const productIds = rawItems.map((item) => item?.id).filter(Boolean);
  const [summaryMap, upstreamCodesByProduct] = await Promise.all([
    loadSalesProductSummaries(db, productIds),
    new VariantUpstreamCodeRepository(db)
      .listByProductIds(productIds)
      .catch(() => new Map()),
  ]);

  return rawItems.map((item) => {
    const images = parseJsonArray(item.images, []);
    const summary = summaryMap.get(item.id);
    const fallbackAvailable = Number(item.available_quantity ?? item.stock_quantity ?? 0);
    const rawUpstreamRows = upstreamCodesByProduct.get(item.id) || [];
    const upstreamRows =
      summary?.activeVariantIds?.size > 0
        ? rawUpstreamRows.filter(
            (row) => !row?.variant_id || summary.activeVariantIds.has(row.variant_id)
          )
        : rawUpstreamRows;
    const primaryUpstreamCode =
      upstreamRows.length > 0 ? toSalesUpstreamCodeDto(upstreamRows[0]) : null;
    const matchedHit = search ? findMatchedUpstreamCode(upstreamRows, search) : null;
    const matchedUpstreamCode = matchedHit
      ? {
          id: matchedHit.id,
          code: matchedHit.code,
          field: matchedHit.field,
          index: matchedHit.index,
          isFolded: matchedHit.isFolded,
        }
      : null;

    const itemPrice = Number(item.price);
    const resolvedPrice =
      summary?.price ??
      (Number.isFinite(itemPrice) && itemPrice > 0 ? itemPrice : null) ??
      primaryUpstreamCode?.standard_price ??
      null;

    return {
      id: item.id,
      name: item.name,
      brand: item.brand || '',
      series: item.series || '',
      category: item.category || '',
      spu: item.spu || '',
      sku: summary?.sampleSku || item.spu || '',
      price: resolvedPrice,
      currency: item.currency || 'CNY',
      images,
      primaryImage: Array.isArray(images) && images.length > 0 ? images[0] : null,
      availableQuantity: summary ? summary.availableQuantity : fallbackAvailable,
      replenishmentQuantity: summary ? summary.replenishmentQuantity : 0,
      variantCount: summary ? summary.variantCount : 0,
      inStockVariantCount: summary ? summary.inStockVariantCount : 0,
      colorSwatches: summary ? summary.colorSwatches : [],
      singleVariant: summary?.singleVariant || null,
      upstreamCodeCount: upstreamRows.length,
      primaryUpstreamCode,
      matchedUpstreamCode,
    };
  });
}
