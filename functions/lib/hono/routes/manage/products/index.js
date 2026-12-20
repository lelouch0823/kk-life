import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { ProductRepository } from '../../../../../repositories/ProductRepository.js';
import { ProductVariantRepository } from '../../../../../repositories/ProductVariantRepository.js';
import { CategoryRepository } from '../../../../../repositories/CategoryRepository.js';
import { parseJsonArray } from '../../../../../api/utils/json.js';
import { buildContainsPattern, buildPrefixPattern, LIKE_ESCAPE_CLAUSE } from '../../../../../api/utils/like.js';
import { withCache } from '../../../middleware/cache.js';
import { CACHE_SCOPES } from '../../../_shared/cache-generation.js';
import { createVersionedKvCache, normalizeCacheRuntime } from '../../../../cache/kv-cache.js';
import { requirePermission } from '../../../middleware/auth.js';
import { buildNoneDataScope, resolveDataScope } from '../../../_shared/data-scope.js';
import { parsePagination } from '../../../_shared/route-helpers.js';
import { ProductCatalogService } from '../../../../../services/ProductCatalogService.js';
import batch from './batch.js';
import exportRoute from './export.js';
import { scheduleAuditEvent } from '../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../_shared/audit-route-contract.js';
import {
  buildRequestFingerprint,
  publishProductCacheEvent,
  runIdempotentCommand,
} from './idempotency-helpers.js';
import { CreateProductSchema } from '../../../schemas/product.js';
import { VisualSearchService } from '../../../../../services/visual-search/VisualSearchService.js';
import { resolveVisualSearchConfig } from '../../../../../services/visual-search/config.js';
import {
  isPinyinCandidateQuery,
  sanitizePinyinInput,
} from '../../../../../../shared/utils/pinyin-match.js';
import { normalizeLookupToken } from '../../../../../../shared/utils/upstream-code-normalizer.js';
import {
  buildManageDiscoveryPayload,
  buildManageSuggestionsFromItems,
  ManageProductSuggestSnapshotService,
} from '../../../../../services/ManageProductSuggestSnapshotService.js';

const app = new Hono();
const PRODUCT_CREATE_COMMAND_TYPE = 'product_create';
const MANAGE_SUGGEST_DIRECT_LIMIT = 200;
const MANAGE_SUGGEST_PINYIN_POOL_LIMIT = 300;
const SUGGEST_PRODUCT_SELECT = `
  SELECT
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
    COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) AS available_quantity,
    CASE WHEN COALESCE(pp.active_variant_count, 0) > 0 THEN 'active' ELSE 'archived' END AS status
  FROM products p
  LEFT JOIN product_projection pp ON pp.product_id = p.id
`;
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'products',
    action: 'product.create',
    severity: 'high',
    targetType: 'product',
  },
  {
    method: 'POST',
    path: '/visual-search',
    domain: 'products',
    action: 'product.visual_search',
    severity: 'normal',
    targetType: 'product',
  },
]);
const PRODUCT_COST_SENSITIVE_FIELDS = new Set([
  'cost_price',
  'costPrice',
  'min_cost_price',
  'minCostPrice',
  'unit_cost',
  'unitCost',
  'purchase_price',
  'purchasePrice',
  'suggested_purchase_price',
  'suggestedPurchasePrice',
]);

function resolveProductDataScope(c) {
  const existing = typeof c?.get === 'function' ? c.get('dataScope') : null;
  if (existing) return existing;
  const user = typeof c?.get === 'function' ? c.get('user') : null;
  if (
    user &&
    (user.role || user.type || Array.isArray(user.assignments) || Array.isArray(user.permissions))
  ) {
    return resolveDataScope(user);
  }
  return buildNoneDataScope();
}

function stripProductCostFields(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripProductCostFields(item, depth + 1));
  }
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    if (PRODUCT_COST_SENSITIVE_FIELDS.has(key)) continue;
    output[key] = stripProductCostFields(entry, depth + 1);
  }
  return output;
}

function maskProductPayloadForScope(c, payload) {
  const canViewCost = Boolean(resolveProductDataScope(c)?.canViewCost);
  return canViewCost ? payload : stripProductCostFields(payload);
}

// 批量导入/导出与写子路由严格保持 products:manage；只读检索端点独立按 products:read 授权并脱敏成本价
app.use('/batch', requirePermission('products:manage'));
app.use('/batch/*', requirePermission('products:manage'));
app.use('/export', requirePermission('products:manage'));
app.use('/export/*', requirePermission('products:manage'));

app.route('/batch', batch);
app.route('/export', exportRoute);

// 统一 Workers-safe 版本化缓存：分类树计数绑定管理端分类+商品双代际号，避免 /suggest 每次击键全表重算
const manageCategoryTreeCache = createVersionedKvCache({
  keyPrefix: 'manage:category:tree:v1:g:',
  scopes: [CACHE_SCOPES.MANAGE_CATEGORIES, CACHE_SCOPES.MANAGE_PRODUCTS],
  kvTtlSeconds: 300,
  memoryTtlMs: 15_000,
  maxMemoryEntries: 1,
  requireKv: false,
  validate: (value) => Array.isArray(value),
  label: 'manage-category-tree-put',
});

const manageSuggestSnapshotService = new ManageProductSuggestSnapshotService();

/** 测试隔离：清空管理端分类树 Isolate 内存缓存 */
export function resetManageCategoryTreeCache() {
  manageCategoryTreeCache.reset();
}

async function queryUpstreamCodeMatchesFromDb(db, normCodeToken) {
  const upstreamMatchByProduct = new Map();
  if (!db || typeof db.prepare !== 'function' || !normCodeToken) {
    return upstreamMatchByProduct;
  }

  let rows = [];
  try {
    const prefixPattern = buildPrefixPattern(normCodeToken);
    const { results: prefixRows = [] } = await db
      .prepare(
        `SELECT product_id, system_code, supplier_code, system_code_norm, supplier_code_norm
         FROM variant_upstream_codes
         WHERE system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE}
         LIMIT 30`
      )
      .bind(prefixPattern, prefixPattern)
      .all();

    if ((prefixRows || []).length >= 30 || normCodeToken.length < 3) {
      rows = prefixRows || [];
    } else {
      const containsCodePattern = buildContainsPattern(normCodeToken);
      const { results: containsRows = [] } = await db
        .prepare(
          `SELECT product_id, system_code, supplier_code, system_code_norm, supplier_code_norm
           FROM variant_upstream_codes
           WHERE system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE}
           LIMIT 30`
        )
        .bind(containsCodePattern, containsCodePattern)
        .all();
      rows = (containsRows || []).length > 0 ? containsRows : prefixRows || [];
    }
  } catch {
    rows = [];
  }

  for (const row of rows) {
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
  return upstreamMatchByProduct;
}

async function loadCachedCategoryTree(c, categoryRepo) {
  try {
    const { env, executionCtx } = normalizeCacheRuntime(c);
    const cached = await manageCategoryTreeCache.get({
      env,
      executionCtx,
      build: async () => categoryRepo.getTreeWithCounts(),
    });
    if (Array.isArray(cached)) {
      return cached;
    }
    const fallbackTree = await categoryRepo.getTreeWithCounts();
    return Array.isArray(fallbackTree) ? fallbackTree : [];
  } catch {
    return [];
  }
}

/**
 * GET /suggest - 管理端实时搜索联想、拼音/款号候选与搜索发现态（对齐销售端能力，覆盖全部状态商品）
 * - 优先命中 Workers-safe 版本化轻量快照（`ManageProductSuggestSnapshotService`，热命中 0 次 D1 读）
 * - KV 缺失、瞬态故障或目录超限时透明回退 D1 有界查询，保持排序与高亮契约 100% 一致
 */
app.get(
  '/suggest',
  requirePermission('products:read'),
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

    const categoryRepo = new CategoryRepository(env.DB);
    const [snapshot, categoryTree] = await Promise.all([
      manageSuggestSnapshotService.getSnapshot(c),
      loadCachedCategoryTree(c, categoryRepo),
    ]);

    // 1. 发现态（空输入）：高频细类、品牌、系列与最近更新商品
    if (!cleanedQuery) {
      if (snapshot) {
        return c.json({
          success: true,
          data: manageSuggestSnapshotService.buildDiscoveryFromSnapshot(snapshot, categoryTree),
        });
      }

      const repo = new ProductRepository(env.DB);
      const [brands, featuredRes] = await Promise.all([
        repo.listAvailableBrands({}).catch(() => []),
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
                   COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) AS available_quantity,
                   CASE WHEN COALESCE(pp.active_variant_count, 0) > 0 THEN 'active' ELSE 'archived' END AS status
                 FROM products p
                 LEFT JOIN product_projection pp ON pp.product_id = p.id
                 ORDER BY
                   CASE WHEN p.images IS NOT NULL AND p.images != '[]' AND p.images != '' THEN 0 ELSE 1 END ASC,
                   p.updated_at DESC
                 LIMIT 12`
              )
              .all()
              .catch(() => ({ results: [] }))
          : Promise.resolve({ results: [] }),
      ]);

      return c.json({
        success: true,
        data: buildManageDiscoveryPayload({
          categoryTree,
          brands,
          featuredProducts: featuredRes?.results || [],
        }),
      });
    }

    // 2. 实时输入联想态
    const normCodeToken = normalizeLookupToken(rawQuery);
    const hasCodeDigit = /\d/.test(normCodeToken);
    const shouldQueryUpstreamCodes =
      Boolean(normCodeToken) && (hasCodeDigit || normCodeToken.length >= 3);

    // 2A. 快照快路径（热命中 0 次 D1 读；覆盖中文、拼音、品牌、SPU 与上游供应商款号）
    if (snapshot) {
      let upstreamMatchByProduct = new Map();
      if (shouldQueryUpstreamCodes) {
        upstreamMatchByProduct = snapshot.upstreamCodesComplete
          ? manageSuggestSnapshotService.resolveUpstreamMatches(snapshot, normCodeToken)
          : await queryUpstreamCodeMatchesFromDb(env.DB, normCodeToken);
      }

      return c.json({
        success: true,
        data: manageSuggestSnapshotService.buildSuggestionsFromSnapshot(snapshot, {
          categoryTree,
          rawQuery,
          cleanedQuery,
          limit,
          upstreamMatchByProduct,
        }),
      });
    }

    // 2B. D1 降级兜底路径（CAT-15: 索引前置召回 + 上游款号精确补查 + 有界拼音候选池）
    const containsPattern = buildContainsPattern(rawQuery);
    const needsPinyinPool = isPinyinCandidateQuery(cleanedQuery);

    const [directRes, pinyinPoolRes, upstreamMatchByProduct] = await Promise.all([
      env.DB && typeof env.DB.prepare === 'function'
        ? env.DB
            .prepare(
              `${SUGGEST_PRODUCT_SELECT}
               WHERE p.name LIKE ? ${LIKE_ESCAPE_CLAUSE}
                  OR p.brand LIKE ? ${LIKE_ESCAPE_CLAUSE}
                  OR p.series LIKE ? ${LIKE_ESCAPE_CLAUSE}
                  OR p.category LIKE ? ${LIKE_ESCAPE_CLAUSE}
                  OR p.spu LIKE ? ${LIKE_ESCAPE_CLAUSE}
                  OR p.product_code LIKE ? ${LIKE_ESCAPE_CLAUSE}
               ORDER BY p.updated_at DESC
               LIMIT ${MANAGE_SUGGEST_DIRECT_LIMIT}`
            )
            .bind(
              containsPattern,
              containsPattern,
              containsPattern,
              containsPattern,
              containsPattern,
              containsPattern
            )
            .all()
            .catch(() => ({ results: [] }))
        : Promise.resolve({ results: [] }),
      needsPinyinPool && env.DB && typeof env.DB.prepare === 'function'
        ? env.DB
            .prepare(
              `${SUGGEST_PRODUCT_SELECT}
               ORDER BY p.updated_at DESC
               LIMIT ${MANAGE_SUGGEST_PINYIN_POOL_LIMIT}`
            )
            .all()
            .catch(() => ({ results: [] }))
        : Promise.resolve({ results: [] }),
      shouldQueryUpstreamCodes
        ? queryUpstreamCodeMatchesFromDb(env.DB, normCodeToken)
        : Promise.resolve(new Map()),
    ]);

    // 合并去重候选行，并精确补查上游款号命中但不在直召/拼音池内的商品（彻底杜绝大库截断）
    const candidateById = new Map();
    for (const row of [...(directRes?.results || []), ...(pinyinPoolRes?.results || [])]) {
      if (row?.id && !candidateById.has(row.id)) {
        candidateById.set(row.id, row);
      }
    }
    const missingUpstreamProductIds = [...upstreamMatchByProduct.keys()].filter(
      (pid) => !candidateById.has(pid)
    );
    if (
      missingUpstreamProductIds.length > 0 &&
      env.DB &&
      typeof env.DB.prepare === 'function'
    ) {
      const hydratedRes = await env.DB
        .prepare(
          `${SUGGEST_PRODUCT_SELECT}
           WHERE p.id IN (SELECT value FROM json_each(?))`
        )
        .bind(JSON.stringify(missingUpstreamProductIds))
        .all()
        .catch(() => ({ results: [] }));
      for (const row of hydratedRes?.results || []) {
        if (row?.id && !candidateById.has(row.id)) {
          candidateById.set(row.id, row);
        }
      }
    }

    return c.json({
      success: true,
      data: buildManageSuggestionsFromItems({
        items: [...candidateById.values()],
        categoryTree,
        rawQuery,
        cleanedQuery,
        limit,
        upstreamMatchByProduct,
      }),
    });
  }
);

/**
 * GET /visual-search/status - 探测管理端以图搜图是否可用
 */
app.get('/visual-search/status', requirePermission('products:manage'), async (c) => {
  const svc = new VisualSearchService(c.env);
  const status = await svc.getPublicStatus();
  return c.json({ success: true, data: status });
});

/**
 * POST /visual-search - 管理端以图搜图（复用 VisualSearchService，支持叠加管理端品牌/分类/库存筛选）
 */
app.post('/visual-search', requirePermission('products:manage'), async (c) => {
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

  // CAT-03: 在调用 arrayBuffer() 将大文件读入内存前先校验体积上限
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

  const brand = readField('brand');
  const category = readField('category');
  const hasStock = readField('hasStock');
  const statusFilter = readField('status');
  const rawLimit = Number(readField('limit'));
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(40, Math.floor(rawLimit)) : 24;

  const filters = {
    stockState: hasStock || 'all',
    brands: brand ? [brand] : [],
    categories: category ? [category] : [],
    seriesList: [],
    status: statusFilter || 'active',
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

  const items = (searchResult.matches || []).map(({ productRow, visualMatch }) => {
    const images = parseJsonArray(productRow.images, []);
    return {
      ...productRow,
      images,
      primaryImage: Array.isArray(images) && images.length > 0 ? images[0] : null,
      visualMatch,
    };
  });

  scheduleAuditEvent(c, {
    domain: 'products',
    action: 'product.visual_search',
    result: 'success',
    severity: 'normal',
    targetType: 'product',
    summary: `Admin visual search matched ${items.length} products`,
    metadata: { matched: items.length, category: category || null, brand: brand || null },
  });

  return c.json({
    success: true,
    data: maskProductPayloadForScope(c, items),
    pagination: {
      page: 1,
      limit,
      total: items.length,
      totalPages: 1,
    },
    visualMeta: searchResult.meta || null,
  });
});

function buildProductCreateRequestFingerprint(body = {}) {
  return buildRequestFingerprint(body);
}

async function publishProductCreatedCacheEvent(c, productId, { commandId, correlationId } = {}) {
  await publishProductCacheEvent(c, 'product_created', [productId], { commandId, correlationId });
}

/**
 * GET / - 搜索商品列表
 * SOTA: 使用边缘缓存 (TTL 60s) 减少 DB 压力
 */
app.get('/', requirePermission('products:read'), withCache(60), async (c) => {
  const { env } = c;
  const { page, limit } = parsePagination(c);
  const search = c.req.query('search');
  const category = c.req.query('category');
  const brand = c.req.query('brand');
  const status = c.req.query('status');
  const hasStock = c.req.query('hasStock');
  const sortBy = c.req.query('sortBy');
  const sortOrder = c.req.query('sortOrder');
  const includeFilters = c.req.query('includeFilters') !== 'false';

  const repo = new ProductRepository(env.DB);
  let precomputedPinyinRecall;
  const cleanedSearch = sanitizePinyinInput(search);
  if (cleanedSearch && isPinyinCandidateQuery(cleanedSearch)) {
    const snapshot = await manageSuggestSnapshotService.getSnapshot(c);
    if (snapshot) {
      precomputedPinyinRecall = manageSuggestSnapshotService.resolvePinyinRecallFromSnapshot(
        snapshot,
        cleanedSearch,
        { status: status || 'all' }
      );
    }
  }
  const result = await repo.search(
    {
      search,
      category,
      brand,
      status,
      hasStock,
      sortBy,
      sortOrder,
      page,
      limit,
      ...(precomputedPinyinRecall ? { precomputedPinyinRecall } : {}),
    },
    { includeFilters }
  );
  const items = (result.items || []).map((item) => ({
    ...item,
    primaryImage: Array.isArray(item.images) && item.images.length > 0 ? item.images[0] : null,
  }));

  return c.json({
    success: true,
    data: maskProductPayloadForScope(c, items),
    pagination: {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages: Math.ceil(result.total / result.limit),
    },
    filters: result.filters || { brands: [], categories: [] },
  });
});

/**
 * GET /filters - 独立的过滤选项端点（更长缓存 TTL 300s）
 * 前端可按需加载，避免每次搜索都携带 filter 数据
 */
app.get('/filters', requirePermission('products:read'), withCache(300), async (c) => {
  const { env } = c;
  const repo = new ProductRepository(env.DB);
  const [brands, categories] = await Promise.all([
    repo.listAvailableBrands(),
    repo.listAvailableCategories(),
  ]);
  return c.json({
    success: true,
    filters: { brands, categories },
  });
});

/**
 * GET /variants - active variant list for purchase-order picker (CAT-04)
 */
app.get('/variants', requirePermission('products:read'), withCache(30), async (c) => {
  const { env } = c;
  const { page, limit } = parsePagination(c, { limit: 50 });
  const keyword = String(c.req.query('search') || '').trim();

  const variantRepo = new ProductVariantRepository(env.DB);
  const result = await variantRepo.listActiveVariantsForPicker({
    search: keyword,
    page,
    limit,
  });

  return c.json({
    success: true,
    data: maskProductPayloadForScope(c, result.items),
    pagination: {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages: result.totalPages,
    },
  });
});

/**
 * POST / - 创建商品
 */
app.post('/', requirePermission('products:manage'), zValidator('json', CreateProductSchema), async (c) => {
  const body = c.req.valid('json');
  const requestFingerprint = buildProductCreateRequestFingerprint(body);
  return runIdempotentCommand(c, {
    commandType: PRODUCT_CREATE_COMMAND_TYPE,
    requestFingerprint,
    mismatchMessage: '同一个幂等键不能提交不同的商品创建请求',
    inFlightMessage: '当前幂等键对应的商品创建命令仍在处理中',
    successStatus: 201,
    execute: async () => {
      const service = new ProductCatalogService(c.env.DB);
      const product = await service.createProduct(c, body, {
        skipCacheInvalidation: true,
      });
      return { success: true, data: product };
    },
    publish: async ({ responseBody, reservation }) => {
      await publishProductCreatedCacheEvent(c, responseBody?.data?.id, {
        commandId: reservation.record?.command_id,
        correlationId: reservation.record?.command_id,
      });
    },
    onSuccess: async (responseBody) => {
      const product = responseBody?.data;
      scheduleAuditEvent(c, {
        domain: 'products',
        action: 'product.create',
        result: 'success',
        severity: 'high',
        targetType: 'product',
        targetId: product.id,
        target_label: product.name,
        summary: `Created product ${product.name}`,
        metadata: { name: product.name, brand: product.brand || null },
      });
    },
  });
});

export default app;
