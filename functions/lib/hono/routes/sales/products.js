import { Hono } from 'hono';
import { ProductRepository } from '../../../../repositories/ProductRepository.js';
import { ProductVariantRepository } from '../../../../repositories/ProductVariantRepository.js';
import { ProductDimensionRepository } from '../../../../repositories/ProductDimensionRepository.js';
import {
  VariantUpstreamCodeRepository,
  toSalesUpstreamCodeDto,
} from '../../../../repositories/VariantUpstreamCodeRepository.js';
import { findMatchedUpstreamCode } from '../../../../../shared/utils/upstream-code-normalizer.js';
import { parseJsonArray, parseJsonObject } from '../../../../api/utils/json.js';
import { chunkArray } from '../../../../lib/db/batch.js';
import { NotFoundError } from '../../errors.js';
import { withCache } from '../../middleware/cache.js';
import { parsePagination } from '../../_shared/route-helpers.js';
import { loadVariantReplenishmentMap } from '../_shared/variant-replenishment.js';

const app = new Hono();

// 销售端商品详情白名单：内部采购/成本/补货运营字段（cost_price、
// suggested_purchase_price、alert_threshold、supplier_sku 等）严禁对销售端暴露
const SALES_PRODUCT_FIELDS = [
  'id',
  'name',
  'sku',
  'spu',
  'brand',
  'series',
  'category',
  'price',
  'currency',
  'description',
  'images',
  'status',
  'specifications',
];
const SALES_VARIANT_FIELDS = [
  'id',
  'product_id',
  'sku',
  'price',
  'status',
  'options_values',
  'image_id',
  'stock_quantity',
];

const COLOR_DIMENSION_NAMES = new Set(['color', 'colour', '颜色', '顏色', '色号']);
const SAFE_IN_CHUNK_SIZE = 80;
const VARIANT_IMAGES_CHUNK_SIZE = 90;
const ALLOWED_SALES_SORT_FIELDS = new Set(['stock', 'updatedAt', 'name']);

async function loadVariantImagesMap(db, variantIds = []) {
  const normalizedIds = [...new Set((variantIds || []).filter(Boolean))];
  const map = new Map();
  if (!db || normalizedIds.length === 0) return map;

  for (const idChunk of chunkArray(normalizedIds, VARIANT_IMAGES_CHUNK_SIZE)) {
    const placeholders = idChunk.map(() => '?').join(',');
    const { results } = await db
      .prepare(
        `SELECT * FROM variant_images
         WHERE variant_id IN (${placeholders})
         ORDER BY is_primary DESC, sort_order ASC, created_at ASC`
      )
      .bind(...idChunk)
      .all();
    for (const row of results || []) {
      const variantId = row?.variant_id;
      if (!variantId) continue;
      if (!map.has(variantId)) map.set(variantId, []);
      map.get(variantId).push(row);
    }
  }

  return map;
}

function pickSalesFields(source = {}, fields = []) {
  const result = {};
  for (const field of fields) {
    if (source[field] !== undefined) {
      result[field] = source[field];
    }
  }
  return result;
}

function getAvailableQuantity(variant = {}) {
  return Number(
    variant?.available_quantity ??
      variant?.available ??
      variant?.stock_quantity ??
      variant?.stockQuantity ??
      0
  );
}

function isSellableSalesVariant(variant = {}) {
  if (variant?.status !== 'active') return false;
  return getAvailableQuantity(variant) > 0;
}

function parseMultiQueryParam(raw = '') {
  return [...new Set(
    String(raw || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  )].slice(0, 20);
}

/**
 * 批量加载商品列表页的安全变体摘要（SKU 样例、颜色标签、可售/在途数量）
 * 严格遵循 D1 IN <= 90 分块上限，且绝不暴露成本/进价等内部运营字段
 */
async function loadSalesProductSummaries(db, productIds = []) {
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
               COALESCE(ib.available, COALESCE(ib.on_hand, pv.stock_quantity, 0)) AS available_quantity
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
  );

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
    const variantPrice = Number(variant.price);
    if (entry.price === null && Number.isFinite(variantPrice) && variantPrice > 0) {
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
      if (COLOR_DIMENSION_NAMES.has(dimName) && !entry._colorSet.has(val) && entry.colorSwatches.length < 4) {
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
 * GET / - 销售端商品列表（支持搜索、品牌/品类/系列/库存多维筛选与排序）
 */
app.get(
  '/',
  withCache(20, {
    condition: (c) =>
      !String(c.req.query('search') || '').trim() &&
      !c.req.query('brand') &&
      !c.req.query('category') &&
      !c.req.query('series') &&
      !c.req.query('stockState') &&
      !c.req.query('sortBy'),
  }),
  async (c) => {
    const { env } = c;
    const { page, limit } = parsePagination(c, { limit: 12 });
    const search = String(c.req.query('search') || '').trim();
    const brands = parseMultiQueryParam(c.req.query('brand') || c.req.query('brands') || '');
    const categories = parseMultiQueryParam(c.req.query('category') || c.req.query('categories') || '');
    const seriesList = parseMultiQueryParam(c.req.query('series') || '');
    const rawStockState = String(c.req.query('stockState') || '').trim().toLowerCase();
    const rawSortBy = String(c.req.query('sortBy') || '').trim();
    const rawSortOrder = String(c.req.query('sortOrder') || '').trim().toLowerCase();
    const includeFilters =
      c.req.query('includeFilters') === '1' || c.req.query('includeFilters') === 'true';

    let hasStock;
    if (rawStockState === 'all') {
      hasStock = undefined;
    } else if (rawStockState === 'out_of_stock') {
      hasStock = 'out_of_stock';
    } else if (rawStockState === 'low_stock') {
      hasStock = 'low_stock';
    } else {
      hasStock = 'in_stock';
    }

    const searchParams = {
      search,
      status: 'active',
      ...(hasStock ? { hasStock } : {}),
      page,
      limit,
    };

    if (brands.length === 1) searchParams.brand = brands[0];
    else if (brands.length > 1) searchParams.brands = brands;

    if (categories.length === 1) searchParams.category = categories[0];
    else if (categories.length > 1) searchParams.categories = categories;

    if (seriesList.length === 1) searchParams.series = seriesList[0];
    else if (seriesList.length > 1) searchParams.seriesList = seriesList;

    if (ALLOWED_SALES_SORT_FIELDS.has(rawSortBy)) {
      searchParams.sortBy = rawSortBy;
      if (rawSortOrder === 'asc' || rawSortOrder === 'desc') {
        searchParams.sortOrder = rawSortOrder;
      }
    }

    const repo = new ProductRepository(env.DB);
    const result = await repo.search(searchParams, { includeFilters });

    const rawItems = result.items || [];
  const [summaryMap, upstreamCodesByProduct] = await Promise.all([
      loadSalesProductSummaries(
        env.DB,
        rawItems.map((item) => item.id).filter(Boolean)
      ),
      new VariantUpstreamCodeRepository(env.DB)
        .listByProductIds(rawItems.map((item) => item.id).filter(Boolean))
        .catch(() => new Map()),
    ]);

    const items = rawItems.map((item) => {
      const images = parseJsonArray(item.images, []);
      const summary = summaryMap.get(item.id);
      const fallbackAvailable = Number(
        item.available_quantity ?? item.stock_quantity ?? 0
      );
      const upstreamRows = upstreamCodesByProduct.get(item.id) || [];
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

    const resolvedTotal = Number(result.total || 0);
    const responseBody = {
      success: true,
      data: items,
      pagination: {
        page: result.page ?? page,
        limit: result.limit ?? limit,
        total: resolvedTotal,
        totalPages: Math.ceil(resolvedTotal / (result.limit ?? limit)),
      },
    };

    if (includeFilters && result.filters) {
      responseBody.filters = {
        brands: Array.isArray(result.filters.brands) ? result.filters.brands : [],
        categories: Array.isArray(result.filters.categories) ? result.filters.categories : [],
        series: Array.isArray(result.filters.series) ? result.filters.series : [],
      };
    }

    return c.json(responseBody);
  }
);

/**
 * GET /:id - 销售端商品详情（含可选变体、实时可售与在途补货）
 */
app.get('/:id', withCache(30), async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const includeOutOfStock =
    c.req.query('includeOutOfStock') === '1' || c.req.query('includeOutOfStock') === 'true';

  const repo = new ProductRepository(env.DB);
  const product = await repo.findById(id);
  if (!product || product.status !== 'active') {
    throw new NotFoundError('Product not found');
  }

  const variantRepo = new ProductVariantRepository(env.DB);
  const dimensionRepo = new ProductDimensionRepository(env.DB);
  const upstreamCodeRepo = new VariantUpstreamCodeRepository(env.DB);

  const rawVariants = await variantRepo.findByProductId(id);
  const variants = includeOutOfStock
    ? rawVariants.filter((variant) => variant?.status === 'active')
    : rawVariants.filter((variant) => isSellableSalesVariant(variant));
  const variantIds = variants.map((variant) => variant.id);

  const [replenishmentMap, variantImagesMap, rawDimensions, upstreamCodesByVariant, productUpstreamMap] =
    await Promise.all([
      loadVariantReplenishmentMap(env.DB, variantIds),
      loadVariantImagesMap(env.DB, variantIds),
      dimensionRepo.listByProduct(id),
      upstreamCodeRepo.listByVariantIds(variantIds).catch(() => new Map()),
      upstreamCodeRepo.listByProductIds([id]).catch(() => new Map()),
    ]);
  const dimensions = rawDimensions
    .filter((dimension) => dimension?.status !== 'archived')
    .map((dimension) => ({
      ...dimension,
      values: (dimension.values || []).filter((value) => value?.status !== 'archived'),
    }));
  const dimensionMap = Object.fromEntries(
    dimensions.map((dimension) => [dimension.id, dimension.name])
  );

  const safeProduct = pickSalesFields(product, SALES_PRODUCT_FIELDS);
  safeProduct.variants = variants.map((variant) => {
    const images = variantImagesMap.get(variant.id) || [];
    const primary = images.find((img) => Number(img.is_primary) === 1) || images[0] || null;
    const replenishment = replenishmentMap.get(variant.id) || {
      replenishment_quantity: 0,
      replenishment_po_count: 0,
    };
    const availableQuantity = getAvailableQuantity(variant);
    const variantUpstreamCodes = (upstreamCodesByVariant.get(variant.id) || []).map(
      toSalesUpstreamCodeDto
    );
    return {
      ...pickSalesFields(variant, SALES_VARIANT_FIELDS),
      images,
      primaryImage: primary?.image_id || variant.image_id || null,
      replenishment_quantity: replenishment.replenishment_quantity,
      replenishment_po_count: replenishment.replenishment_po_count,
      available_quantity: availableQuantity,
      in_stock: availableQuantity > 0,
      upstream_codes: variantUpstreamCodes,
    };
  });
  safeProduct.upstream_codes = (productUpstreamMap.get(id) || []).map(toSalesUpstreamCodeDto);
  safeProduct.dimensions = dimensions;
  safeProduct.dimension_map = dimensionMap;

  return c.json({ success: true, data: safeProduct });
});

export default app;
