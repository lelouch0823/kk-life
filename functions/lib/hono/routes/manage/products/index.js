import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { ProductRepository } from '../../../../../repositories/ProductRepository.js';
import { ProductVariantRepository } from '../../../../../repositories/ProductVariantRepository.js';
import { CategoryRepository } from '../../../../../repositories/CategoryRepository.js';
import { parseJsonArray } from '../../../../../api/utils/json.js';
import { buildContainsPattern, buildPrefixPattern, LIKE_ESCAPE_CLAUSE } from '../../../../../api/utils/like.js';
import { withCache } from '../../../middleware/cache.js';
import { CACHE_SCOPES, getCacheGeneration } from '../../../_shared/cache-generation.js';
import { safeWaitUntil } from '../../../../async/wait-until.js';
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
  matchTextWithPinyin,
  sanitizePinyinInput,
} from '../../../../../../shared/utils/pinyin-match.js';
import { normalizeLookupToken } from '../../../../../../shared/utils/upstream-code-normalizer.js';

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

// 严格单条目 Isolate 内存缓存：分类树计数绑定管理端分类+商品双代际号，避免 /suggest 每次击键全表重算
const MANAGE_CATEGORY_TREE_MEMORY_TTL_MS = 15_000;
const MANAGE_CATEGORY_TREE_KV_TTL_SECONDS = 300;
const MANAGE_CATEGORY_TREE_KV_PREFIX = 'manage:category:tree:v1:g:';
let manageCategoryTreeMemo = null;

async function loadCachedCategoryTree(c, categoryRepo) {
  try {
    const env = c?.env;
    let genKey = null;
    if (env) {
      try {
        const [catGen, prodGen] = await Promise.all([
          getCacheGeneration(env, CACHE_SCOPES.MANAGE_CATEGORIES),
          getCacheGeneration(env, CACHE_SCOPES.MANAGE_PRODUCTS),
        ]);
        genKey = `${catGen}:${prodGen}`;
      } catch {
        genKey = null;
      }
    }

    const now = Date.now();
    if (
      genKey &&
      manageCategoryTreeMemo &&
      manageCategoryTreeMemo.genKey === genKey &&
      manageCategoryTreeMemo.expiresAt > now
    ) {
      return manageCategoryTreeMemo.tree;
    }

    const kvKey = genKey ? `${MANAGE_CATEGORY_TREE_KV_PREFIX}${genKey}` : null;
    if (kvKey && env?.KV) {
      try {
        const cached = await env.KV.get(kvKey, 'json');
        if (Array.isArray(cached)) {
          manageCategoryTreeMemo = {
            genKey,
            tree: cached,
            expiresAt: now + MANAGE_CATEGORY_TREE_MEMORY_TTL_MS,
          };
          return cached;
        }
      } catch {
        // KV 异常时回退 D1 且不缓存异常态
      }
    }

    const tree = await categoryRepo.getTreeWithCounts();
    if (genKey && Array.isArray(tree)) {
      manageCategoryTreeMemo = {
        genKey,
        tree,
        expiresAt: Date.now() + MANAGE_CATEGORY_TREE_MEMORY_TTL_MS,
      };
      if (kvKey && env?.KV) {
        safeWaitUntil(
          c,
          () => env.KV.put(kvKey, JSON.stringify(tree), { expirationTtl: MANAGE_CATEGORY_TREE_KV_TTL_SECONDS }),
          'manage-category-tree-put'
        );
      }
    }
    return tree;
  } catch {
    return [];
  }
}

/**
 * GET /suggest - 管理端实时搜索联想、拼音/款号候选与搜索发现态（对齐销售端能力，覆盖全部状态商品）
 * - 空 q：返回高频分类/品牌/商品候选池与精选带图商品（驱动「猜你想搜」）
 * - 非空 q：返回品类直达、品牌直达与商品联想（含中文、拼音首字母、SPU 与上游供应商款号匹配及高亮下标）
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

    const repo = new ProductRepository(env.DB);
    const categoryRepo = new CategoryRepository(env.DB);
    const loadCategoryTree = () => loadCachedCategoryTree(c, categoryRepo);

    // 1. 发现态（空输入）：高频细类、品牌、系列与最近更新商品
    if (!cleanedQuery) {
      const [categoryTree, brands, featuredRes] = await Promise.all([
        loadCategoryTree(),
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

      const minorNodes = (categoryTree || [])
        .flatMap((g) => (g.children || []).map((child) => ({ ...child, parentName: g.name })))
        .sort((a, b) => Number(b.product_count || 0) - Number(a.product_count || 0));
      for (const minor of minorNodes.slice(0, 6)) {
        pushHot(minor.name, 'category', {
          count: Number(minor.product_count || 0),
          parentName: minor.parentName,
        });
      }
      for (const major of (categoryTree || []).slice(0, 4)) {
        pushHot(major.name, 'category', { count: Number(major.product_count || 0) });
      }
      for (const brand of (brands || []).slice(0, 6)) {
        pushHot(brand, 'brand');
      }
      const featuredRows = featuredRes?.results || [];
      for (const prod of featuredRows.slice(0, 6)) {
        if (prod?.name && prod.name.length <= 18) {
          pushHot(prod.name, 'product', { id: prod.id });
        }
      }

      return c.json({
        success: true,
        data: {
          mode: 'discovery',
          query: '',
          suggestions: [],
          totalMatched: 0,
          discovery: {
            hotKeywords: hotPool.slice(0, 24),
            categories: (categoryTree || []).map((g) => ({
              id: g.id,
              name: g.name,
              count: Number(g.product_count || 0),
            })),
          },
        },
      });
    }

    // 2. 实时输入联想态（CAT-15: 索引前置召回 + 上游款号精确补查 + 有界拼音候选池，替代无序 LIMIT 4000 全表扫描）
    const normCodeToken = normalizeLookupToken(rawQuery);
    const hasCodeDigit = /\d/.test(normCodeToken);
    const shouldQueryUpstreamCodes =
      Boolean(normCodeToken) && (hasCodeDigit || normCodeToken.length >= 3);
    const containsPattern = buildContainsPattern(rawQuery);
    const needsPinyinPool = isPinyinCandidateQuery(cleanedQuery);

    const [directRes, pinyinPoolRes, categoryTree, upstreamCodeHits] = await Promise.all([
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
      loadCategoryTree(),
      shouldQueryUpstreamCodes && env.DB && typeof env.DB.prepare === 'function'
        ? (async () => {
            try {
              const prefixPattern = buildPrefixPattern(normCodeToken);
              const { results: prefixRows = [] } = await env.DB.prepare(
                `SELECT product_id, system_code, supplier_code, system_code_norm, supplier_code_norm
                 FROM variant_upstream_codes
                 WHERE system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE}
                 LIMIT 30`
              )
                .bind(prefixPattern, prefixPattern)
                .all();
              if ((prefixRows || []).length >= 30 || normCodeToken.length < 3) {
                return { results: prefixRows || [] };
              }
              const containsCodePattern = buildContainsPattern(normCodeToken);
              const { results: containsRows = [] } = await env.DB.prepare(
                `SELECT product_id, system_code, supplier_code, system_code_norm, supplier_code_norm
                 FROM variant_upstream_codes
                 WHERE system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE}
                 LIMIT 30`
              )
                .bind(containsCodePattern, containsCodePattern)
                .all();
              return { results: (containsRows || []).length > 0 ? containsRows : prefixRows || [] };
            } catch {
              return { results: [] };
            }
          })()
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
    const candidateRows = [...candidateById.values()];

    const categorySuggestions = [];
    for (const group of categoryTree || []) {
      const majorMatch = matchTextWithPinyin(group.name || '', rawQuery);
      if (majorMatch.matched) {
        categorySuggestions.push({
          type: 'category',
          id: `cat:${group.id}`,
          categoryId: group.id,
          text: group.name,
          value: group.name,
          count: Number(group.product_count || 0),
          matchIndices: majorMatch.indices,
          matchKind: majorMatch.kind,
          _score: majorMatch.score + 5,
        });
      }
      for (const child of group.children || []) {
        const childMatch = matchTextWithPinyin(child.name || '', rawQuery);
        if (childMatch.matched) {
          categorySuggestions.push({
            type: 'category',
            id: `cat:${child.id}`,
            categoryId: child.id,
            parentId: group.id,
            text: child.name,
            value: child.name,
            parentName: group.name,
            count: Number(child.product_count || 0),
            matchIndices: childMatch.indices,
            matchKind: childMatch.kind,
            _score: childMatch.score + 12,
          });
        }
      }
    }
    categorySuggestions.sort((a, b) => b._score - a._score || (b.count || 0) - (a.count || 0));

    const brandMap = new Map();
    const productMatches = [];
    const lowerRaw = rawQuery.toLowerCase();
    const tokens = cleanedQuery.split(/\s+/).filter(Boolean);

    for (const row of candidateRows) {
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
        productMatches.push({
          type: 'product',
          id: row.id,
          text: row.name,
          brand: row.brand || '',
          series: row.series || '',
          category: row.category || '',
          spu: row.spu || '',
          sku: matchedCode || row.spu || '',
          matchedCode,
          status: row.status || 'archived',
          price: Number.isFinite(priceNum) && priceNum > 0 ? priceNum : null,
          currency: row.currency || 'CNY',
          primaryImage: Array.isArray(images) && images.length > 0 ? images[0] : null,
          availableQuantity: Math.max(0, Number(row.available_quantity || 0)),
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
        (b.status === 'active' ? 1 : 0) - (a.status === 'active' ? 1 : 0) ||
        String(a.text || '').length - String(b.text || '').length
    );

    const topCategories = categorySuggestions.slice(0, 2).map(({ _score, ...rest }) => rest);
    const productSlots = Math.max(4, limit - topCategories.length - brandSuggestions.length);
    const topProducts = productMatches.slice(0, productSlots).map(({ _score, ...rest }) => rest);

    return c.json({
      success: true,
      data: {
        mode: 'suggest',
        query: rawQuery,
        normalizedQuery: cleanedQuery,
        totalMatched: productMatches.length,
        suggestions: [...topCategories, ...brandSuggestions, ...topProducts],
      },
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
