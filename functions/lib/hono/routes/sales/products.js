import { Hono } from 'hono';
import { ProductRepository } from '../../../../repositories/ProductRepository.js';
import { ProductVariantRepository } from '../../../../repositories/ProductVariantRepository.js';
import { ProductDimensionRepository } from '../../../../repositories/ProductDimensionRepository.js';
import {
  VariantUpstreamCodeRepository,
  toSalesUpstreamCodeDto,
} from '../../../../repositories/VariantUpstreamCodeRepository.js';
import { findMatchedUpstreamCode } from '../../../../../shared/utils/upstream-code-normalizer.js';
import {
  isNonSellableBoutiqueCategory,
  NON_SELLABLE_CATEGORY_IDS,
  SELLABLE_CATEGORY_TREE,
} from '../../../../../shared/utils/category-taxonomy.js';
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
 * 构建销售端 6 大在售一级大类 -> 30 个在售二级细类分组筛选树（SQL UNION + GROUP BY 下推去重聚合，自动剔除专柜非卖品/试用装与空细类）
 */
async function buildSalesCategoryGroups(db, repo, baseFilters = {}, availableCategories = []) {
  const flatAvailableSet = new Set(
    (Array.isArray(availableCategories) ? availableCategories : [])
      .map((c) => String(c || '').trim())
      .filter((c) => c && !isNonSellableBoutiqueCategory(c))
  );

  // 通过 SQL UNION 归一 (product_id, minor_id, major_id) 后在 D1 内 GROUP BY 聚合 COUNT(DISTINCT product_id)，
  // 最多返回 <= 40 行聚合计数，零全表拉内存、零行数截断
  let minorCounts = null;
  let majorCounts = null;

  if (db && typeof db.prepare === 'function' && typeof repo?.buildProductFilterClause === 'function') {
    try {
      const { clause, params } = await repo.buildProductFilterClause(baseFilters, {
        omit: ['category'],
      });

      try {
        const { results: aggRows = [] } = await db
          .prepare(
            `WITH matched_products AS (
               SELECT p.id AS product_id, p.category AS category_name
               FROM products p
               LEFT JOIN product_projection pp ON pp.product_id = p.id
               WHERE ${clause}
             ),
             normalized_pairs AS (
               SELECT mp.product_id, c.id AS minor_id, COALESCE(c.parent_id, c.id) AS major_id
               FROM matched_products mp
               JOIN categories c ON c.name = mp.category_name
               UNION
               SELECT mp.product_id, c.id AS minor_id, COALESCE(c.parent_id, c.id) AS major_id
               FROM matched_products mp
               JOIN product_categories pc ON pc.product_id = mp.product_id
               JOIN categories c ON c.id = pc.category_id
             )
             SELECT 'minor' AS level, minor_id AS category_id, COUNT(DISTINCT product_id) AS product_count
             FROM normalized_pairs
             GROUP BY minor_id
             UNION ALL
             SELECT 'major' AS level, major_id AS category_id, COUNT(DISTINCT product_id) AS product_count
             FROM normalized_pairs
             GROUP BY major_id`
          )
          .bind(...params)
          .all();

        if (Array.isArray(aggRows) && aggRows.length > 0) {
          minorCounts = new Map();
          majorCounts = new Map();
          for (const row of aggRows) {
            const count = Number(row?.product_count) || 0;
            if (!row?.category_id || count <= 0) continue;
            if (row.level === 'minor') {
              minorCounts.set(row.category_id, count);
            } else if (row.level === 'major') {
              majorCounts.set(row.category_id, count);
            }
          }
        }
      } catch {
        // categories 或 product_categories 表未就绪时，回退至单表 GROUP BY p.category 聚合
      }

      if ((!minorCounts || minorCounts.size === 0) && (!majorCounts || majorCounts.size === 0)) {
        const { results: fallbackRows = [] } = await db
          .prepare(
            `SELECT p.category AS category_name, COUNT(DISTINCT p.id) AS product_count
             FROM products p
             LEFT JOIN product_projection pp ON pp.product_id = p.id
             WHERE ${clause} AND p.category IS NOT NULL AND p.category != ''
             GROUP BY p.category`
          )
          .bind(...params)
          .all();

        const minorIdByName = new Map();
        const majorIdByName = new Map();
        const majorIdByMinorId = new Map();
        for (const group of SELLABLE_CATEGORY_TREE) {
          majorIdByName.set(group.name, group.id);
          for (const child of group.children) {
            minorIdByName.set(child.name, child.id);
            majorIdByMinorId.set(child.id, group.id);
          }
        }

        const fallbackMinor = new Map();
        const fallbackMajor = new Map();
        for (const row of fallbackRows || []) {
          const count = Number(row?.product_count) || 0;
          const catName = String(row?.category_name || '').trim();
          if (!catName || count <= 0) continue;
          const minorId = minorIdByName.get(catName);
          if (minorId) {
            fallbackMinor.set(minorId, (fallbackMinor.get(minorId) || 0) + count);
            const majorId = majorIdByMinorId.get(minorId);
            if (majorId) {
              fallbackMajor.set(majorId, (fallbackMajor.get(majorId) || 0) + count);
            }
            continue;
          }
          const directMajorId = majorIdByName.get(catName);
          if (directMajorId) {
            fallbackMajor.set(directMajorId, (fallbackMajor.get(directMajorId) || 0) + count);
          }
        }
        if (fallbackMinor.size > 0 || fallbackMajor.size > 0) {
          minorCounts = fallbackMinor;
          majorCounts = fallbackMajor;
        }
      }
    } catch {
      minorCounts = null;
      majorCounts = null;
    }
  }

  const hasAggregatedCounts =
    (minorCounts && minorCounts.size > 0) || (majorCounts && majorCounts.size > 0);

  const groups = [];
  for (const group of SELLABLE_CATEGORY_TREE) {
    if (hasAggregatedCounts) {
      const children = [];
      let sumChildren = 0;
      for (const child of group.children) {
        const childCount = minorCounts?.get(child.id) || 0;
        if (childCount <= 0) continue;
        sumChildren += childCount;
        children.push({
          id: child.id,
          name: child.name,
          sortOrder: child.sortOrder,
          count: childCount,
        });
      }
      const groupCount = majorCounts?.get(group.id) || sumChildren;
      if (children.length > 0 || groupCount > 0) {
        groups.push({
          id: group.id,
          name: group.name,
          sortOrder: group.sortOrder,
          count: groupCount,
          children,
        });
      }
    } else if (flatAvailableSet.size > 0) {
      const children = group.children
        .filter((child) => flatAvailableSet.has(child.name) || flatAvailableSet.has(child.id))
        .map((child) => ({
          id: child.id,
          name: child.name,
          sortOrder: child.sortOrder,
        }));
      if (children.length > 0 || flatAvailableSet.has(group.name) || flatAvailableSet.has(group.id)) {
        groups.push({
          id: group.id,
          name: group.name,
          sortOrder: group.sortOrder,
          children,
        });
      }
    }
  }

  return groups;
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
      !c.req.query('sortBy') &&
      c.req.query('facetsOnly') !== '1' &&
      c.req.query('facetsOnly') !== 'true',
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
    const facetsOnly =
      c.req.query('facetsOnly') === '1' || c.req.query('facetsOnly') === 'true';
    const includeFilters =
      facetsOnly ||
      c.req.query('includeFilters') === '1' ||
      c.req.query('includeFilters') === 'true';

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
      excludeBoutiqueVm: true,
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
    const effectiveSearchParams = facetsOnly ? { ...searchParams, page: 1, limit: 1 } : searchParams;
    const result = await repo.search(
      effectiveSearchParams,
      facetsOnly ? { includeFilters: true, skipItems: true } : { includeFilters }
    );

    const resolvedTotal = Number(result.total || 0);
    if (facetsOnly) {
      const safeCategories = (
        Array.isArray(result.filters?.categories) ? result.filters.categories : []
      ).filter((cat) => !isNonSellableBoutiqueCategory(cat));
      const categoryGroups = await buildSalesCategoryGroups(
        env.DB,
        repo,
        searchParams,
        safeCategories
      );
      return c.json({
        success: true,
        data: [],
        pagination: {
          page: 1,
          limit: 0,
          total: resolvedTotal,
          totalPages: 0,
        },
        filters: {
          brands: Array.isArray(result.filters?.brands) ? result.filters.brands : [],
          categories: safeCategories,
          series: Array.isArray(result.filters?.series) ? result.filters.series : [],
          ...(categoryGroups.length > 0 ? { categoryGroups } : {}),
        },
      });
    }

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
      const safeCategories = (
        Array.isArray(result.filters.categories) ? result.filters.categories : []
      ).filter((cat) => !isNonSellableBoutiqueCategory(cat));
      const categoryGroups = await buildSalesCategoryGroups(
        env.DB,
        repo,
        searchParams,
        safeCategories
      );
      responseBody.filters = {
        brands: Array.isArray(result.filters.brands) ? result.filters.brands : [],
        categories: safeCategories,
        series: Array.isArray(result.filters.series) ? result.filters.series : [],
        ...(categoryGroups.length > 0 ? { categoryGroups } : {}),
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
  let hasNonSellableCategoryLink = false;
  if (product && env.DB && typeof env.DB.prepare === 'function') {
    try {
      const vmLink = await env.DB
        .prepare(
          `SELECT 1 AS hit FROM product_categories
           WHERE product_id = ? AND category_id IN (SELECT value FROM json_each(?))
           LIMIT 1`
        )
        .bind(id, JSON.stringify(NON_SELLABLE_CATEGORY_IDS))
        .first();
      hasNonSellableCategoryLink = Boolean(vmLink?.hit);
    } catch {
      hasNonSellableCategoryLink = false;
    }
  }
  if (
    !product ||
    product.status !== 'active' ||
    isNonSellableBoutiqueCategory(product.category) ||
    hasNonSellableCategoryLink
  ) {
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
