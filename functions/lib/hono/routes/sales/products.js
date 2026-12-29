import { Hono } from 'hono';
import { ProductRepository } from '../../../../repositories/ProductRepository.js';
import { ProductVariantRepository } from '../../../../repositories/ProductVariantRepository.js';
import { ProductDimensionRepository } from '../../../../repositories/ProductDimensionRepository.js';
import {
  VariantUpstreamCodeRepository,
  toSalesUpstreamCodeDto,
} from '../../../../repositories/VariantUpstreamCodeRepository.js';
import { normalizeLookupToken } from '../../../../../shared/utils/upstream-code-normalizer.js';
import {
  isNonSellableBoutiqueCategory,
  SELLABLE_CATEGORY_TREE,
} from '../../../../../shared/utils/category-taxonomy.js';
import { safeWaitUntil } from '../../../../lib/async/wait-until.js';
import { isProductInNonSellableCategory } from '../../../../services/SalesCatalogPolicy.js';
import {
  buildAsciiPrefixUpperBound,
  SalesCatalogSnapshotService,
} from '../../../../services/SalesCatalogSnapshotService.js';
import { CACHE_SCOPES, getCacheGeneration } from '../../../../lib/hono/_shared/cache-generation.js';
import {
  matchTextWithPinyin,
  sanitizePinyinInput,
} from '../../../../../shared/utils/pinyin-match.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../../../../api/utils/like.js';
import { parseJsonArray } from '../../../../api/utils/json.js';
import { chunkArray } from '../../../../lib/db/batch.js';
import { NotFoundError } from '../../errors.js';
import { withCache } from '../../middleware/cache.js';
import { resolveRequestIp } from '../../middleware/rateLimit.js';
import { parsePagination } from '../../_shared/route-helpers.js';
import { loadVariantReplenishmentMap } from '../_shared/variant-replenishment.js';
import { VisualSearchService } from '../../../../services/visual-search/VisualSearchService.js';
import { resolveVisualSearchConfig } from '../../../../services/visual-search/config.js';
import { StoreInventoryService } from '../../../../services/StoreInventoryService.js';
import { buildSalesProductCards } from './_shared/product-card-builder.js';

const app = new Hono();

// 销售端以图搜图单账号频控（6 次/分，40 次/时；有界内存上限防泄漏 + KV 跨实例同步）
const VISUAL_RATE_MAX_ENTRIES = 2000;
const visualRateMemory = new Map();

function pruneVisualRateMemory(minBucket, hourBucket) {
  const activeMinSuffix = `:${minBucket}`;
  const activeHourSuffix = `:${hourBucket}`;
  for (const key of visualRateMemory.keys()) {
    const isCurrentMin = key.startsWith('vsearch:rl:m:') && key.endsWith(activeMinSuffix);
    const isCurrentHour = key.startsWith('vsearch:rl:h:') && key.endsWith(activeHourSuffix);
    if (!isCurrentMin && !isCurrentHour) {
      visualRateMemory.delete(key);
    }
  }
  while (visualRateMemory.size >= VISUAL_RATE_MAX_ENTRIES) {
    const oldestKey = visualRateMemory.keys().next().value;
    if (oldestKey === undefined) break;
    visualRateMemory.delete(oldestKey);
  }
}

async function enforceVisualSearchPerUserRateLimit(c) {
  const rawSpId = c.get('salesperson')?.id;
  const salespersonId = rawSpId
    ? String(rawSpId)
    : `anon:${resolveRequestIp(c.req) || 'unknown'}`;
  const kv = c.env?.AI_KV || c.env?.KV || null;
  const now = Date.now();
  const minBucket = Math.floor(now / 60_000);
  const hourBucket = Math.floor(now / 3_600_000);

  const checks = [
    { key: `vsearch:rl:m:${salespersonId}:${minBucket}`, limit: 6, ttl: 120, retryAfter: 60 },
    { key: `vsearch:rl:h:${salespersonId}:${hourBucket}`, limit: 40, ttl: 3700, retryAfter: 600 },
  ];

  for (const check of checks) {
    let count = 0;
    if (kv) {
      try {
        count = Number.parseInt((await kv.get(check.key)) || '0', 10) || 0;
      } catch {
        count = visualRateMemory.get(check.key) || 0;
      }
    } else {
      count = visualRateMemory.get(check.key) || 0;
    }

    if (count >= check.limit) {
      return { allowed: false, retryAfter: check.retryAfter };
    }

    const nextCount = count + 1;
    if (!visualRateMemory.has(check.key) && visualRateMemory.size >= VISUAL_RATE_MAX_ENTRIES) {
      pruneVisualRateMemory(minBucket, hourBucket);
    }
    visualRateMemory.set(check.key, nextCount);
    if (kv) {
      safeWaitUntil(
        c,
        () => kv.put(check.key, String(nextCount), { expirationTtl: check.ttl }),
        'visual-search-rate-limit'
      );
    }
  }

  return { allowed: true, retryAfter: 0 };
}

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

const VARIANT_IMAGES_CHUNK_SIZE = 90;
const ALLOWED_SALES_SORT_FIELDS = new Set(['recommended', 'stock', 'updatedAt', 'name', 'price']);
const SUGGEST_CANDIDATE_LIMIT = 4000;

function parseOptionalNonNegativePrice(raw) {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return parsed;
}

async function loadVariantImagesMap(db, variantIds = []) {
  const normalizedIds = [...new Set((variantIds || []).filter(Boolean))];
  const map = new Map();
  if (!db || normalizedIds.length === 0) return map;

  for (const idChunk of chunkArray(normalizedIds, VARIANT_IMAGES_CHUNK_SIZE)) {
    const placeholders = idChunk.map(() => '?').join(',');
    const { results } = await db
      .prepare(
        `SELECT vi.*
         FROM variant_images vi
         JOIN files f ON f.id = vi.image_id AND f.is_deleted = 0
         WHERE vi.variant_id IN (${placeholders})
         ORDER BY vi.is_primary DESC, vi.sort_order ASC, vi.created_at ASC`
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
            `WITH matched_products AS MATERIALIZED (
               SELECT p.id AS product_id, p.category AS category_name
               FROM products p
               LEFT JOIN product_projection pp ON pp.product_id = p.id
               WHERE ${clause}
             ),
             normalized_pairs AS MATERIALIZED (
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

  // 收集数据库里存在商品计数但尚未出现在静态树中的在售子分类（同时兼容管理端自建子类与 0112 迁移前过渡期）
  const knownChildIds = new Set(
    SELLABLE_CATEGORY_TREE.flatMap((g) => (g.children || []).map((c) => c.id))
  );
  const extraChildrenByMajor = new Map();
  if (hasAggregatedCounts && minorCounts && db && typeof db.prepare === 'function') {
    const unknownMinorIds = [...minorCounts.keys()].filter(
      (id) => !knownChildIds.has(id) && !isNonSellableBoutiqueCategory(id)
    );
    if (unknownMinorIds.length > 0) {
      try {
        const { results: extraRows = [] } = await db
          .prepare(
            `SELECT id, name, parent_id, sort_order
             FROM categories
             WHERE id IN (SELECT value FROM json_each(?))
             ORDER BY sort_order ASC, name COLLATE NOCASE`
          )
          .bind(JSON.stringify(unknownMinorIds))
          .all();
        for (const row of extraRows) {
          const parentId = row?.parent_id;
          if (!parentId || isNonSellableBoutiqueCategory(parentId) || isNonSellableBoutiqueCategory(row.name)) {
            continue;
          }
          const count = minorCounts.get(row.id) || 0;
          if (count <= 0) continue;
          if (!extraChildrenByMajor.has(parentId)) extraChildrenByMajor.set(parentId, []);
          extraChildrenByMajor.get(parentId).push({
            id: row.id,
            name: row.name,
            sortOrder: Number(row.sort_order) || 999,
            count,
          });
        }
      } catch {
        /* 极简 mock DB 跳过动态子分类补充 */
      }
    }
  }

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
      for (const extraChild of extraChildrenByMajor.get(group.id) || []) {
        sumChildren += extraChild.count;
        children.push(extraChild);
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
 * GET / - 销售端商品列表（支持搜索、品牌/品类/系列/库存多维筛选与排序）
 */
app.get(
  '/',
  withCache(20, {
    condition: (c) => {
      const stockState = String(c.req.query('stockState') || '').trim().toLowerCase();
      const sortBy = String(c.req.query('sortBy') || '').trim();
      return (
        !String(c.req.query('search') || '').trim() &&
        !c.req.query('brand') &&
        !c.req.query('brands') &&
        !c.req.query('category') &&
        !c.req.query('categories') &&
        !c.req.query('series') &&
        (!stockState || stockState === 'all' || stockState === 'in_stock') &&
        (!sortBy || sortBy === 'recommended') &&
        !c.req.query('sortOrder') &&
        !c.req.query('minPrice') &&
        !c.req.query('maxPrice') &&
        c.req.query('facetsOnly') !== '1' &&
        c.req.query('facetsOnly') !== 'true'
      );
    },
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
    let minPrice = parseOptionalNonNegativePrice(c.req.query('minPrice'));
    let maxPrice = parseOptionalNonNegativePrice(c.req.query('maxPrice'));
    if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
      [minPrice, maxPrice] = [maxPrice, minPrice];
    }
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
      ...(minPrice !== undefined ? { minPrice } : {}),
      ...(maxPrice !== undefined ? { maxPrice } : {}),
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
    } else {
      // 销售端「综合推荐」默认排序：品类权重（瓷器最大、杂志文具最小）→ 有库存 → 有图 → 创建时间倒序
      searchParams.sortBy = 'recommended';
    }

    const snapshotService = new SalesCatalogSnapshotService();
    const snapshot = await snapshotService.getSnapshot(c);

    if (snapshot) {
      const extraMatchedProductIds = search
        ? await snapshotService.loadSearchExtraProductIds(env.DB, search)
        : null;
      const snapResult = snapshotService.queryCatalogFromSnapshot(snapshot, {
        search,
        brands,
        categories,
        seriesList,
        stockState: hasStock || 'all',
        minPrice,
        maxPrice,
        sortBy: searchParams.sortBy,
        sortOrder: searchParams.sortOrder || 'desc',
        page,
        limit,
        includeFilters,
        facetsOnly,
        extraMatchedProductIds,
      });

      if (facetsOnly) {
        return c.json({
          success: true,
          data: [],
          pagination: {
            page: 1,
            limit: 0,
            total: snapResult.total,
            totalPages: 0,
          },
          filters: snapResult.filters,
        });
      }

      const repo = new ProductRepository(env.DB);
      const rawItems = snapResult.pageIds.length > 0 ? await repo.findByIds(snapResult.pageIds) : [];
      const items = await buildSalesProductCards(env.DB, rawItems, { search });
      const resolvedTotal = Number(snapResult.total || 0);

      const responseBody = {
        success: true,
        data: items,
        pagination: {
          page: snapResult.page,
          limit: snapResult.limit,
          total: resolvedTotal,
          totalPages: Math.ceil(resolvedTotal / snapResult.limit),
        },
      };

      if (includeFilters && snapResult.filters) {
        responseBody.filters = snapResult.filters;
      }

      return c.json(responseBody);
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
    const items = await buildSalesProductCards(env.DB, rawItems, { search });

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
 * GET /catalog-index - 销售端本地 IndexedDB 版本化目录索引（支持 gen / ETag 304 零传输校验，必须注册在 /:id 之前）
 */
app.get('/catalog-index', async (c) => {
  const { env } = c;
  const noStoreHeaders = {
    'Cache-Control': 'private, no-store, max-age=0',
  };

  if (!env?.KV) {
    return c.json({ success: true, data: { available: false } }, 200, noStoreHeaders);
  }

  const clientGen = String(c.req.query('gen') || '').trim();
  const ifNoneMatch = String(c.req.header('If-None-Match') || '').trim();
  let currentGen = null;
  try {
    currentGen = await getCacheGeneration(env, CACHE_SCOPES.SALES_PRODUCTS);
  } catch {
    currentGen = null;
  }

  if (currentGen !== null) {
    const expectedEtag = `"v2:${currentGen}"`;
    if (ifNoneMatch === expectedEtag) {
      return c.body(null, 304, {
        ...noStoreHeaders,
        ETag: expectedEtag,
      });
    }
    if (clientGen && clientGen === String(currentGen)) {
      return c.json(
        {
          success: true,
          data: {
            available: true,
            notModified: true,
            generation: String(currentGen),
          },
        },
        200,
        {
          ...noStoreHeaders,
          ETag: expectedEtag,
        }
      );
    }
  }

  const snapshotService = new SalesCatalogSnapshotService();
  const snapshot = await snapshotService.getSnapshot(c);
  if (!snapshot) {
    return c.json({ success: true, data: { available: false } }, 200, noStoreHeaders);
  }

  const payload = snapshotService.toClientCatalogIndex(snapshot);
  const etag = `"v2:${payload.generation}"`;
  return c.json({ success: true, data: payload }, 200, {
    ...noStoreHeaders,
    ETag: etag,
  });
});

function withCrossClientSuggestAliases(data = {}) {
  if (!data || typeof data !== 'object') return data;
  const normalized = { ...data };
  if (Array.isArray(data.suggestions)) {
    normalized.suggestions = data.suggestions.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const text = item.text ?? item.label ?? item.name ?? '';
      return {
        ...item,
        text,
        label: item.label ?? text,
        ...(item.type === 'product' && item.name === undefined ? { name: text } : {}),
      };
    });
  }
  if (data.discovery && typeof data.discovery === 'object') {
    normalized.discovery = {
      ...data.discovery,
      ...(Array.isArray(data.discovery.hotKeywords)
        ? {
            hotKeywords: data.discovery.hotKeywords.map((kw) => {
              if (!kw || typeof kw !== 'object') return kw;
              const text = kw.text ?? kw.keyword ?? kw.label ?? '';
              return {
                ...kw,
                text,
                label: kw.label ?? text,
                keyword: kw.keyword ?? text,
              };
            }),
          }
        : {}),
    };
  }
  return normalized;
}

/**
 * GET /suggest - 销售端实时搜索联想、拼音候选与搜索页发现态（必须注册在 /:id 之前）
 * - 空 q：返回实时在售热门词、在售大类与精选推荐商品（驱动搜索发现态「猜你想搜 / 精选热选」）
 * - 非空 q：返回品类直达、品牌直达与商品联想（支持中文子串、全拼/首字母/IME 未上屏拼音、款号实时命中及高亮下标）
 */
app.get(
  '/suggest',
  withCache(30, {
    condition: (c) => !String(c.req.query('q') || '').trim(),
  }),
  async (c) => {
    const { env } = c;
    const rawQuery = String(c.req.query('q') || '').trim();
    const cleanedQuery = sanitizePinyinInput(rawQuery);
    const requestedLimit = Number(c.req.query('limit'));
    const limit =
      Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.floor(requestedLimit), 16)
        : 10;

    const snapshotService = new SalesCatalogSnapshotService();
    const snapshot = await snapshotService.getSnapshot(c);

    // 快照命中时：发现态零 D1 查询，实时联想仅在 >=3 位或含数字时查一次活跃可售 variant_upstream_codes
    if (snapshot) {
      if (!cleanedQuery) {
        return c.json({
          success: true,
          data: withCrossClientSuggestAliases(snapshotService.buildDiscoveryFromSnapshot(snapshot)),
        });
      }

      const snapshotProductIds = new Set(
        (snapshot.items || []).map((item) => item?.id).filter(Boolean)
      );
      const normCodeToken = normalizeLookupToken(rawQuery);
      const hasCodeDigit = /\d/.test(normCodeToken);
      const shouldQueryUpstreamCodes =
        Boolean(normCodeToken) && (hasCodeDigit || normCodeToken.length >= 3);
      const upstreamCodeHits =
        shouldQueryUpstreamCodes && env.DB && typeof env.DB.prepare === 'function'
          ? await (async () => {
              const upperBound = buildAsciiPrefixUpperBound(normCodeToken);
              const queryContainsFallback = () =>
                env.DB
                  .prepare(
                    `SELECT vuc.product_id, vuc.system_code, vuc.supplier_code, vuc.system_code_norm, vuc.supplier_code_norm
                     FROM variant_upstream_codes vuc
                     LEFT JOIN product_variants pv ON pv.id = vuc.variant_id
                     WHERE vuc.status = 'active'
                       AND (vuc.variant_id IS NULL OR pv.status = 'active')
                       AND (vuc.system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR vuc.supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE})
                     LIMIT 100`
                  )
                  .bind(buildContainsPattern(normCodeToken), buildContainsPattern(normCodeToken))
                  .all()
                  .catch(() =>
                    env.DB
                      .prepare(
                        `SELECT product_id, system_code, supplier_code, system_code_norm, supplier_code_norm
                         FROM variant_upstream_codes
                         WHERE status = 'active'
                           AND (system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE})
                         LIMIT 60`
                      )
                      .bind(buildContainsPattern(normCodeToken), buildContainsPattern(normCodeToken))
                      .all()
                      .catch(() => ({ results: [] }))
                  );

              // 先走 B-Tree 范围前缀索引（纯拼音/非款号输入仅读 ~2 行，绝不扫全表 vuc）；
              // 仅当含数字且前缀结果不足时才回退包含匹配（支持后段款号检索）。
              if (upperBound) {
                try {
                  const prefixRes = await env.DB
                    .prepare(
                      `WITH matched_vuc AS MATERIALIZED (
                         SELECT product_id, variant_id, system_code, supplier_code, system_code_norm, supplier_code_norm
                         FROM variant_upstream_codes
                         WHERE status = 'active'
                           AND TRIM(system_code_norm) <> ''
                           AND system_code_norm >= ? AND system_code_norm < ?
                         UNION
                         SELECT product_id, variant_id, system_code, supplier_code, system_code_norm, supplier_code_norm
                         FROM variant_upstream_codes
                         WHERE status = 'active'
                           AND supplier_code_norm IS NOT NULL AND supplier_code_norm <> ''
                           AND supplier_code_norm >= ? AND supplier_code_norm < ?
                       )
                       SELECT mv.product_id, mv.system_code, mv.supplier_code, mv.system_code_norm, mv.supplier_code_norm
                       FROM matched_vuc mv
                       LEFT JOIN product_variants pv ON pv.id = mv.variant_id
                       WHERE mv.variant_id IS NULL OR pv.status = 'active'
                       LIMIT 100`
                    )
                    .bind(normCodeToken, upperBound, normCodeToken, upperBound)
                    .all();
                  const prefixRows = prefixRes?.results || [];
                  if (prefixRows.length >= 30 || !hasCodeDigit) {
                    return { results: prefixRows };
                  }
                  const containsRes = await queryContainsFallback();
                  return (containsRes?.results || []).length > 0
                    ? containsRes
                    : { results: prefixRows };
                } catch {
                  if (!hasCodeDigit) return { results: [] };
                }
              }

              return hasCodeDigit ? queryContainsFallback() : { results: [] };
            })()
          : { results: [] };

      const upstreamMatchByProduct = new Map();
      for (const row of upstreamCodeHits?.results || []) {
        if (
          !row?.product_id ||
          !snapshotProductIds.has(row.product_id) ||
          upstreamMatchByProduct.has(row.product_id)
        ) {
          continue;
        }
        const sysNorm = String(row.system_code_norm || '');
        const supNorm = String(row.supplier_code_norm || '');
        const sysHit = sysNorm.includes(normCodeToken);
        const matchedNorm = sysHit ? sysNorm : supNorm;
        upstreamMatchByProduct.set(row.product_id, {
          code: sysHit ? row.system_code || row.supplier_code : row.supplier_code || row.system_code,
          isExact: matchedNorm === normCodeToken,
          isPrefix: matchedNorm.startsWith(normCodeToken),
        });
      }

      return c.json({
        success: true,
        data: withCrossClientSuggestAliases(
          snapshotService.buildSuggestionsFromSnapshot(
            snapshot,
            rawQuery,
            limit,
            upstreamMatchByProduct
          )
        ),
      });
    }

    const repo = new ProductRepository(env.DB);
    const baseFilters = {
      status: 'active',
      excludeBoutiqueVm: true,
    };

    // 1. 发现态（空输入）：聚合真实在售大类、热门品牌/系列与精选带图在售单品
    if (!cleanedQuery) {
      const { clause, params } = await repo.buildProductFilterClause(baseFilters);
      const [categoryGroups, brands, series, featuredRes] = await Promise.all([
        buildSalesCategoryGroups(env.DB, repo, baseFilters, []),
        repo.listAvailableBrands(baseFilters).catch(() => []),
        repo.listAvailableSeries(baseFilters).catch(() => []),
        env.DB && typeof env.DB.prepare === 'function'
          ? env.DB
              .prepare(
                `SELECT
                   p.id,
                   p.name,
                   p.brand,
                   p.series,
                   p.category,
                   p.spu,
                   p.images,
                   p.currency,
                   COALESCE(pp.min_price, 0) AS price,
                   COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) AS available_quantity
                 FROM products p
                 LEFT JOIN product_projection pp ON pp.product_id = p.id
                 WHERE ${clause}
                 ORDER BY
                   CASE WHEN COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) > 0 THEN 0 ELSE 1 END ASC,
                   CASE WHEN p.images IS NOT NULL AND p.images != '[]' AND p.images != '' THEN 0 ELSE 1 END ASC,
                   COALESCE(pp.total_available, 0) DESC,
                   p.updated_at DESC
                 LIMIT 12`
              )
              .bind(...params)
              .all()
              .catch(() => ({ results: [] }))
          : Promise.resolve({ results: [] }),
      ]);

      const featuredRows = featuredRes?.results || [];
      const featuredProducts = featuredRows.slice(0, 6).map((item) => {
        const images = parseJsonArray(item.images, []);
        const priceNum = Number(item.price);
        return {
          id: item.id,
          name: item.name,
          brand: item.brand || '',
          series: item.series || '',
          category: item.category || '',
          sku: item.spu || '',
          price: Number.isFinite(priceNum) && priceNum > 0 ? priceNum : null,
          currency: item.currency || 'CNY',
          primaryImage: Array.isArray(images) && images.length > 0 ? images[0] : null,
          availableQuantity: Math.max(0, Number(item.available_quantity || 0)),
        };
      });

      // 组织「猜你想搜」多源候选池（供前端按每页 8 条轮换「换一批」，均来自真实在售库数据）
      const hotPool = [];
      const seenHot = new Set();
      const pushHot = (text, kind, extra = {}) => {
        const normalized = String(text || '').trim();
        if (!normalized) return;
        const key = normalized.toLowerCase();
        if (seenHot.has(key)) return;
        seenHot.add(key);
        hotPool.push({ text: normalized, kind, ...extra });
      };

      // 精选高热在售细类（按款数降序）
      const sortedMinors = categoryGroups
        .flatMap((g) => (g.children || []).map((child) => ({ ...child, parentName: g.name })))
        .sort((a, b) => (b.count || 0) - (a.count || 0));
      for (const minor of sortedMinors.slice(0, 6)) {
        pushHot(minor.name, 'category', { count: minor.count, parentName: minor.parentName });
      }
      for (const brand of (brands || []).slice(0, 6)) {
        pushHot(brand, 'brand');
      }
      for (const ser of (series || []).slice(0, 6)) {
        pushHot(ser, 'keyword');
      }
      for (const prod of featuredRows.slice(0, 8)) {
        if (prod?.name && prod.name.length <= 16) {
          pushHot(prod.name, 'product', { id: prod.id });
        }
      }

      return c.json({
        success: true,
        data: withCrossClientSuggestAliases({
          mode: 'discovery',
          query: '',
          suggestions: [],
          totalMatched: 0,
          discovery: {
            hotKeywords: hotPool.slice(0, 24),
            categories: categoryGroups.map((g) => ({
              id: g.id,
              name: g.name,
              count: g.count || 0,
              childrenCount: Array.isArray(g.children) ? g.children.length : 0,
            })),
            featuredProducts,
          },
        }),
      });
    }

    // 2. 实时输入联想态（支持中文子串、全拼/首字母/IME 未上屏拼音、品牌与款号联想）
    const { clause, params } = await repo.buildProductFilterClause(baseFilters);
    const normCodeToken = normalizeLookupToken(rawQuery);
    const hasCodeDigit = /\d/.test(normCodeToken);
    // 纯 1~2 位字母优先视作拼音缩写（如 mg / tp），仅 >=3 位或含数字时查款号子串，防止 2 字母随机撞款号抢占首位
    const shouldQueryUpstreamCodes =
      Boolean(normCodeToken) && (hasCodeDigit || normCodeToken.length >= 3);

    const [candidateRes, categoryGroups, upstreamCodeHits] = await Promise.all([
      env.DB && typeof env.DB.prepare === 'function'
        ? env.DB
            .prepare(
              `SELECT
                 p.id,
                 p.name,
                 p.brand,
                 p.series,
                 p.category,
                 p.spu,
                 p.product_code,
                 p.images,
                 p.currency,
                 COALESCE(pp.min_price, 0) AS price,
                 COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) AS available_quantity
               FROM products p
               LEFT JOIN product_projection pp ON pp.product_id = p.id
               WHERE ${clause}
               LIMIT ${SUGGEST_CANDIDATE_LIMIT}`
            )
            .bind(...params)
            .all()
            .catch(() => ({ results: [] }))
        : Promise.resolve({ results: [] }),
      buildSalesCategoryGroups(env.DB, repo, baseFilters, []),
      shouldQueryUpstreamCodes && env.DB && typeof env.DB.prepare === 'function'
        ? env.DB
            .prepare(
              `SELECT vuc.product_id, vuc.system_code, vuc.supplier_code, vuc.system_code_norm, vuc.supplier_code_norm
               FROM variant_upstream_codes vuc
               JOIN products p ON p.id = vuc.product_id
               LEFT JOIN product_projection pp ON pp.product_id = p.id
               LEFT JOIN product_variants pv ON pv.id = vuc.variant_id
               WHERE vuc.status = 'active'
                 AND (vuc.variant_id IS NULL OR pv.status = 'active')
                 AND ${clause}
                 AND (vuc.system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR vuc.supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE})
               LIMIT 30`
            )
            .bind(...params, buildContainsPattern(normCodeToken), buildContainsPattern(normCodeToken))
            .all()
            .catch(() =>
              env.DB
                .prepare(
                  `SELECT product_id, system_code, supplier_code, system_code_norm, supplier_code_norm
                   FROM variant_upstream_codes
                   WHERE status = 'active'
                     AND (system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE})
                   LIMIT 30`
                )
                .bind(buildContainsPattern(normCodeToken), buildContainsPattern(normCodeToken))
                .all()
                .catch(() => ({ results: [] }))
            )
        : Promise.resolve({ results: [] }),
    ]);

    const upstreamMatchByProduct = new Map();
    for (const row of upstreamCodeHits?.results || []) {
      if (!row?.product_id || upstreamMatchByProduct.has(row.product_id)) continue;
      const sysNorm = String(row.system_code_norm || '');
      const supNorm = String(row.supplier_code_norm || '');
      const sysHit = sysNorm.includes(normCodeToken);
      const matchedNorm = sysHit ? sysNorm : supNorm;
      upstreamMatchByProduct.set(row.product_id, {
        code: sysHit ? row.system_code || row.supplier_code : row.supplier_code || row.system_code,
        isExact: matchedNorm === normCodeToken,
        isPrefix: matchedNorm.startsWith(normCodeToken),
      });
    }

    // 2a. 品类联想（匹配一二级在售品类树，带实时在售款数与高亮下标）
    const categorySuggestions = [];
    for (const group of categoryGroups) {
      const majorMatch = matchTextWithPinyin(group.name, rawQuery);
      if (majorMatch.matched) {
        categorySuggestions.push({
          type: 'category',
          id: `cat:${group.name}`,
          text: group.name,
          value: group.name,
          count: group.count || 0,
          matchIndices: majorMatch.indices,
          matchKind: majorMatch.kind,
          _score: majorMatch.score + 5,
        });
      }
      for (const child of group.children || []) {
        const childMatch = matchTextWithPinyin(child.name, rawQuery);
        if (childMatch.matched) {
          categorySuggestions.push({
            type: 'category',
            id: `cat:${child.name}`,
            text: child.name,
            value: child.name,
            parentName: group.name,
            count: child.count || 0,
            matchIndices: childMatch.indices,
            matchKind: childMatch.kind,
            _score: childMatch.score + 12,
          });
        }
      }
    }
    categorySuggestions.sort((a, b) => b._score - a._score || (b.count || 0) - (a.count || 0));

    // 2b. 品牌联想 & 商品实时联想
    const brandMap = new Map();
    const productMatches = [];
    const lowerRaw = rawQuery.toLowerCase();
    const tokens = cleanedQuery.split(/\s+/).filter(Boolean);

    for (const row of candidateRes?.results || []) {
      if (!row?.id) continue;

      if (row.brand) {
        const bKey = row.brand.toLowerCase();
        if (!brandMap.has(bKey)) {
          const bMatch = matchTextWithPinyin(row.brand, rawQuery);
          brandMap.set(bKey, {
            matched: bMatch.matched,
            name: row.brand,
            score: bMatch.score,
            indices: bMatch.indices,
            kind: bMatch.kind,
            count: 1,
          });
        } else {
          brandMap.get(bKey).count += 1;
        }
      }

      const nameMatch = matchTextWithPinyin(row.name || '', rawQuery);
      let bestScore = nameMatch.matched ? nameMatch.score + 30 : 0;
      let matchIndices = nameMatch.matched ? nameMatch.indices : [];
      let matchKind = nameMatch.matched ? nameMatch.kind : 'none';
      let matchedCode = '';

      const upstreamHit = upstreamMatchByProduct.get(row.id);
      if (upstreamHit?.code) {
        matchedCode = upstreamHit.code;
        const codeScore = upstreamHit.isExact
          ? 135
          : hasCodeDigit
            ? upstreamHit.isPrefix
              ? 122
              : 115
            : upstreamHit.isPrefix
              ? 96
              : 74;
        if (bestScore < codeScore) {
          bestScore = codeScore;
          matchKind = 'code';
        }
      } else if (
        shouldQueryUpstreamCodes &&
        ((row.spu && String(row.spu).toLowerCase().includes(lowerRaw)) ||
          (row.product_code && String(row.product_code).toLowerCase().includes(lowerRaw)))
      ) {
        matchedCode = row.spu || row.product_code || '';
        const codeScore = hasCodeDigit ? 114 : 74;
        if (bestScore < codeScore) {
          bestScore = codeScore;
          matchKind = 'code';
        }
      }

      if (bestScore === 0) {
        const brandHit = matchTextWithPinyin(row.brand || '', rawQuery);
        const seriesHit = matchTextWithPinyin(row.series || '', rawQuery);
        const catHit = matchTextWithPinyin(row.category || '', rawQuery);
        if (brandHit.matched) {
          bestScore = brandHit.score;
          matchKind = brandHit.kind;
        } else if (seriesHit.matched) {
          bestScore = seriesHit.score;
          matchKind = seriesHit.kind;
        } else if (catHit.matched) {
          bestScore = catHit.score - 5;
          matchKind = catHit.kind;
        } else if (tokens.length >= 2) {
          const combined = `${row.name || ''} ${row.brand || ''} ${row.series || ''} ${row.category || ''}`;
          const combinedHit = matchTextWithPinyin(combined, rawQuery);
          if (combinedHit.matched) {
            bestScore = combinedHit.score;
            matchKind = combinedHit.kind;
          }
        }
      }

      if (bestScore > 0) {
        const images = parseJsonArray(row.images, []);
        const priceNum = Number(row.price);
        const availableQuantity = Math.max(0, Number(row.available_quantity || 0));
        productMatches.push({
          type: 'product',
          id: row.id,
          text: row.name,
          brand: row.brand || '',
          series: row.series || '',
          category: row.category || '',
          sku: matchedCode || row.spu || '',
          matchedCode,
          price: Number.isFinite(priceNum) && priceNum > 0 ? priceNum : null,
          currency: row.currency || 'CNY',
          primaryImage: Array.isArray(images) && images.length > 0 ? images[0] : null,
          availableQuantity,
          matchIndices,
          matchKind,
          _score: bestScore,
        });
      }
    }

    const brandSuggestions = [...brandMap.values()]
      .filter((entry) => entry.matched)
      .sort((a, b) => b.score - a.score || b.count - a.count)
      .slice(0, 2)
      .map((entry) => ({
        type: 'brand',
        id: `brand:${entry.name}`,
        text: entry.name,
        value: entry.name,
        count: entry.count,
        matchIndices: entry.indices,
        matchKind: entry.kind,
      }));

    productMatches.sort(
      (a, b) =>
        b._score - a._score ||
        (b.availableQuantity > 0 ? 1 : 0) - (a.availableQuantity > 0 ? 1 : 0) ||
        String(a.text || '').length - String(b.text || '').length
    );

    const topCategories = categorySuggestions.slice(0, 2).map(({ _score, ...rest }) => rest);
    const productSlots = Math.max(4, limit - topCategories.length - brandSuggestions.length);
    const topProducts = productMatches.slice(0, productSlots).map(({ _score, ...rest }) => rest);

    return c.json({
      success: true,
      data: withCrossClientSuggestAliases({
        mode: 'suggest',
        query: rawQuery,
        normalizedQuery: cleanedQuery,
        totalMatched: productMatches.length,
        suggestions: [...topCategories, ...brandSuggestions, ...topProducts],
      }),
    });
  }
);

/**
 * GET /visual-search/status - 探测销售端以图搜图是否开启及当日额度状态（不暴露内部配额明细）
 */
app.get('/visual-search/status', async (c) => {
  const svc = new VisualSearchService(c.env);
  const status = await svc.getPublicStatus();
  return c.json({ success: true, data: status });
});

/**
 * POST /visual-search - 销售端拍照 / 以图搜图（multipart/form-data，支持叠加品类/品牌/系列/库存/价格二次筛选）
 */
app.post('/visual-search', async (c) => {
  const rl = await enforceVisualSearchPerUserRateLimit(c);
  if (!rl.allowed) {
    c.header('Retry-After', String(rl.retryAfter));
    return c.json(
      {
        success: false,
        error: '拍照识款请求过于频繁，请稍后再试',
        code: 'VISUAL_SEARCH_RATE_LIMITED',
        retryAfterSeconds: rl.retryAfter,
      },
      429
    );
  }

  let formData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json(
      { success: false, error: '请使用 multipart/form-data 上传商品图片', code: 'INVALID_IMAGE' },
      400
    );
  }

  const imageEntry = formData.get('image');
  if (!imageEntry || typeof imageEntry === 'string' || typeof imageEntry.arrayBuffer !== 'function') {
    return c.json(
      { success: false, error: '请上传要识别的商品图片', code: 'INVALID_IMAGE' },
      400
    );
  }

  // 在调用 arrayBuffer() 将大文件读入 Worker 内存前先按 imageEntry.size 前置硬限拦截，防 OOM
  const visualConfig = resolveVisualSearchConfig(c.env);
  if (
    Number.isFinite(Number(imageEntry.size)) &&
    Number(imageEntry.size) > visualConfig.maxImageBytes
  ) {
    return c.json(
      {
        success: false,
        error: `图片体积超过上限 (${Math.round(visualConfig.maxImageBytes / 1024)} KB)`,
        code: 'IMAGE_TOO_LARGE',
      },
      413
    );
  }

  const imageBytes = new Uint8Array(await imageEntry.arrayBuffer());
  const readField = (key) => {
    const val = formData.get(key);
    return typeof val === 'string' ? val.trim() : '';
  };

  let minPrice = parseOptionalNonNegativePrice(readField('minPrice'));
  let maxPrice = parseOptionalNonNegativePrice(readField('maxPrice'));
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
    [minPrice, maxPrice] = [maxPrice, minPrice];
  }

  const rawLimit = Number(readField('limit'));
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(36, Math.floor(rawLimit)) : 24;

  const filters = {
    stockState: readField('stockState') || 'all',
    brands: parseMultiQueryParam(readField('brand') || readField('brands')),
    categories: parseMultiQueryParam(readField('category') || readField('categories')),
    seriesList: parseMultiQueryParam(readField('series')),
    ...(minPrice !== undefined ? { minPrice } : {}),
    ...(maxPrice !== undefined ? { maxPrice } : {}),
  };

  let executionCtx = null;
  try {
    executionCtx = c.executionCtx;
  } catch {
    executionCtx = null;
  }

  const svc = new VisualSearchService(c.env);
  let searchResult;
  try {
    searchResult = await svc.searchByImage({
      imageBytes,
      filters,
      limit,
      executionCtx,
    });
  } catch (err) {
    if (err?.statusCode === 429 && err?.retryAfterSeconds) {
      c.header('Retry-After', String(err.retryAfterSeconds));
      return c.json(
        {
          success: false,
          error: err.message,
          code: err.code || 'VISUAL_SEARCH_QUOTA_EXCEEDED',
          retryAfterSeconds: err.retryAfterSeconds,
        },
        429
      );
    }
    throw err;
  }

  const matches = Array.isArray(searchResult.matches) ? searchResult.matches : [];
  const rawProductRows = [];
  const matchMetaByProductId = new Map();
  for (const match of matches) {
    const productRow = match?.productRow;
    if (!productRow?.id) continue;
    rawProductRows.push(productRow);
    if (!matchMetaByProductId.has(productRow.id)) {
      const visualMeta = { ...match };
      delete visualMeta.productRow;
      matchMetaByProductId.set(productRow.id, visualMeta);
    }
  }

  const baseCards = await buildSalesProductCards(c.env.DB, rawProductRows);
  const items = baseCards.map((card) => ({
    ...card,
    ...(matchMetaByProductId.get(card.id) || {}),
  }));

  return c.json({
    success: true,
    data: items,
    meta: searchResult.meta,
  });
});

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
  const nonSellable = product
    ? await isProductInNonSellableCategory(env.DB, id, product.category)
    : false;
  if (!product || product.status !== 'active' || nonSellable) {
    throw new NotFoundError('Product not found');
  }

  const variantRepo = new ProductVariantRepository(env.DB);
  const dimensionRepo = new ProductDimensionRepository(env.DB);
  const upstreamCodeRepo = new VariantUpstreamCodeRepository(env.DB);

  const rawVariants = await variantRepo.findByProductId(id);
  const activeVariantIdSet = new Set(
    rawVariants.filter((variant) => variant?.status === 'active').map((variant) => variant.id)
  );
  const variants = includeOutOfStock
    ? rawVariants.filter((variant) => variant?.status === 'active')
    : rawVariants.filter((variant) => isSellableSalesVariant(variant));
  const variantIds = variants.map((variant) => variant.id);

  const salesperson = c.get('salesperson');
  const dataScope = c.get('dataScope') || null;
  const activeStoreId = c.req.query('storeId') || salesperson?.storeId || null;

  const fallbackVariantImageIds = [
    ...new Set(variants.map((v) => v?.image_id).filter(Boolean)),
  ];
  const loadDeletedFallbackImageIds = async () => {
    const deletedSet = new Set();
    if (!env.DB || typeof env.DB.prepare !== 'function' || fallbackVariantImageIds.length === 0) {
      return deletedSet;
    }
    try {
      for (const idChunk of chunkArray(fallbackVariantImageIds, 45)) {
        const placeholders = idChunk.map(() => '?').join(',');
        const { results } = await env.DB
          .prepare(
            `SELECT f.id, f.storage_key
             FROM files f
             WHERE (f.id IN (${placeholders}) OR f.storage_key IN (${placeholders}))
               AND f.is_deleted = 1
               AND NOT EXISTS (
                 SELECT 1 FROM files active_f
                 WHERE active_f.is_deleted = 0
                   AND (active_f.id = f.id OR active_f.storage_key = f.storage_key)
               )`
          )
          .bind(...idChunk, ...idChunk)
          .all();
        for (const row of results || []) {
          if (row?.id) deletedSet.add(row.id);
          if (row?.storage_key) deletedSet.add(row.storage_key);
        }
      }
    } catch {
      // 极简测试库缺 files 表时安全回退
    }
    return deletedSet;
  };

  const [
    replenishmentMap,
    variantImagesMap,
    deletedFallbackImageSet,
    rawDimensions,
    upstreamCodesByVariant,
    productUpstreamMap,
    storeInventoryByVariant,
  ] = await Promise.all([
    loadVariantReplenishmentMap(env.DB, variantIds),
    loadVariantImagesMap(env.DB, variantIds),
    loadDeletedFallbackImageIds(),
    dimensionRepo.listByProduct(id),
    upstreamCodeRepo.listByVariantIds(variantIds).catch(() => new Map()),
    upstreamCodeRepo.listByProductIds([id]).catch(() => new Map()),
    new StoreInventoryService(env.DB)
      .resolveVisibleStoreInventory(variantIds, {
        scope: dataScope,
        viewerStoreIds: salesperson?.salesStoreIds?.length
          ? salesperson.salesStoreIds
          : salesperson?.storeId
            ? [salesperson.storeId]
            : [],
        activeStoreId,
      })
      .catch(() => ({})),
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
    const safeVariantImageId =
      variant.image_id && !deletedFallbackImageSet.has(variant.image_id)
        ? variant.image_id
        : null;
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
      image_id: safeVariantImageId,
      images,
      primaryImage: primary?.image_id || safeVariantImageId || null,
      replenishment_quantity: replenishment.replenishment_quantity,
      replenishment_po_count: replenishment.replenishment_po_count,
      available_quantity: availableQuantity,
      in_stock: availableQuantity > 0,
      upstream_codes: variantUpstreamCodes,
      store_inventory: storeInventoryByVariant[variant.id] || {
        visibilityMode: 'off',
        ownStores: [],
        peerStores: [],
      },
    };
  });
  safeProduct.upstream_codes = (productUpstreamMap.get(id) || [])
    .filter((code) => !code?.variant_id || activeVariantIdSet.has(code.variant_id))
    .map(toSalesUpstreamCodeDto);
  safeProduct.dimensions = dimensions;
  safeProduct.dimension_map = dimensionMap;

  return c.json({ success: true, data: safeProduct });
});

export default app;
