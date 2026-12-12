import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { ProductRepository } from '../../../../../repositories/ProductRepository.js';
import { CategoryRepository } from '../../../../../repositories/CategoryRepository.js';
import { parseJsonArray, parseJsonObject } from '../../../../../api/utils/json.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../../../../../api/utils/like.js';
import { withCache } from '../../../middleware/cache.js';
import { requirePermission } from '../../../middleware/auth.js';
import { parsePagination } from '../../../_shared/route-helpers.js';
import { createManagedProduct } from './create-product.js';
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
import {
  matchTextWithPinyin,
  sanitizePinyinInput,
} from '../../../../../../shared/utils/pinyin-match.js';
import { normalizeLookupToken } from '../../../../../../shared/utils/upstream-code-normalizer.js';

const app = new Hono();
const PRODUCT_CREATE_COMMAND_TYPE = 'product_create';
const MANAGE_SUGGEST_CANDIDATE_LIMIT = 4000;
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
app.use('*', requirePermission('products:manage'));

app.route('/batch', batch);
app.route('/export', exportRoute);

/**
 * GET /suggest - 管理端实时搜索联想、拼音/款号候选与搜索发现态（对齐销售端能力，覆盖全部状态商品）
 * - 空 q：返回高频分类/品牌/商品候选池与精选带图商品（驱动「猜你想搜」）
 * - 非空 q：返回品类直达、品牌直达与商品联想（含中文、拼音首字母、SPU 与上游供应商款号匹配及高亮下标）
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

    const repo = new ProductRepository(env.DB);
    const categoryRepo = new CategoryRepository(env.DB);
    const loadCategoryTree = async () => {
      try {
        return await categoryRepo.getTreeWithCounts();
      } catch {
        return [];
      }
    };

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

    // 2. 实时输入联想态（中文 + 拼音首字母 + SPU + 上游供应商款号 + 分类 + 品牌）
    const normCodeToken = normalizeLookupToken(rawQuery);
    const hasCodeDigit = /\d/.test(normCodeToken);
    const shouldQueryUpstreamCodes =
      Boolean(normCodeToken) && (hasCodeDigit || normCodeToken.length >= 3);

    const [candidateRes, categoryTree, upstreamCodeHits] = await Promise.all([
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
                 COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) AS available_quantity,
                 CASE WHEN COALESCE(pp.active_variant_count, 0) > 0 THEN 'active' ELSE 'archived' END AS status
               FROM products p
               LEFT JOIN product_projection pp ON pp.product_id = p.id
               LIMIT ${MANAGE_SUGGEST_CANDIDATE_LIMIT}`
            )
            .all()
            .catch(() => ({ results: [] }))
        : Promise.resolve({ results: [] }),
      loadCategoryTree(),
      shouldQueryUpstreamCodes && env.DB && typeof env.DB.prepare === 'function'
        ? env.DB
            .prepare(
              `SELECT product_id, system_code, supplier_code, system_code_norm, supplier_code_norm
               FROM variant_upstream_codes
               WHERE system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE} OR supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE}
               LIMIT 30`
            )
            .bind(buildContainsPattern(normCodeToken), buildContainsPattern(normCodeToken))
            .all()
            .catch(() => ({ results: [] }))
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
app.get('/visual-search/status', async (c) => {
  const svc = new VisualSearchService(c.env);
  const status = await svc.getPublicStatus();
  return c.json({ success: true, data: status });
});

/**
 * POST /visual-search - 管理端以图搜图（复用 VisualSearchService，支持叠加管理端品牌/分类/库存筛选）
 */
app.post('/visual-search', async (c) => {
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

  let items = (searchResult.matches || []).map(({ productRow, visualMatch }) => {
    const images = parseJsonArray(productRow.images, []);
    return {
      ...productRow,
      images,
      primaryImage: Array.isArray(images) && images.length > 0 ? images[0] : null,
      visualMatch,
    };
  });

  if (statusFilter) {
    items = items.filter((item) => item.status === statusFilter);
  }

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
    data: items,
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
app.get('/', withCache(60), async (c) => {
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
    data: items,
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
app.get('/filters', withCache(300), async (c) => {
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
 * GET /variants - active variant list for purchase-order picker
 */
app.get('/variants', withCache(30), async (c) => {
  const { env } = c;
  const { page, limit, offset } = parsePagination(c, { limit: 50 });
  const keyword = String(c.req.query('search') || '').trim();

  let where = 'WHERE pv.status = ?';
  const binds = ['active'];
  if (keyword) {
    where += `
          AND (
            p.name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.brand LIKE ? ${LIKE_ESCAPE_CLAUSE} OR p.spu LIKE ? ${LIKE_ESCAPE_CLAUSE} OR pv.sku LIKE ? ${LIKE_ESCAPE_CLAUSE} OR pv.variant_code LIKE ? ${LIKE_ESCAPE_CLAUSE}
          )
        `;
    const like = buildContainsPattern(keyword);
    binds.push(like, like, like, like, like);
  }

  const countSql = `
      SELECT COUNT(*) AS total
      FROM product_variants pv
      JOIN products p ON p.id = pv.product_id
      ${where}
    `;

  const listSql = `
      SELECT
        pv.id AS variant_id,
        pv.product_id,
        p.name AS product_name,
        p.brand,
        p.spu,
        p.images AS product_images,
        pv.sku AS variant_sku,
        pv.variant_code,
        pv.options_values AS variant_options,
        pv.cost_price,
        COALESCE(ib.on_hand, pv.stock_quantity, 0) AS stock_quantity,
        COALESCE(ib.available, COALESCE(ib.on_hand, pv.stock_quantity, 0)) AS available_quantity,
        pv.alert_threshold,
        pv.moq,
        pv.pack_size,
        pv.order_step,
        pv.image_id AS variant_image_id
      FROM product_variants pv
      JOIN products p ON p.id = pv.product_id
      LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
      ${where}
      ORDER BY p.updated_at DESC, p.created_at DESC, pv.created_at ASC
      LIMIT ? OFFSET ?
    `;

  const countResult = await env.DB.prepare(countSql)
    .bind(...binds)
    .all();
  const total = Number(countResult?.results?.[0]?.total || 0);

  const listResult = await env.DB.prepare(listSql)
    .bind(...binds, limit, offset)
    .all();
  const items = (listResult?.results || []).map((row) => {
    const productImages = parseJsonArray(row.product_images, []);
    const variantOptions = parseJsonObject(row.variant_options, {});
    return {
      variant_id: row.variant_id,
      product_id: row.product_id,
      product_name: row.product_name,
      brand: row.brand || '',
      spu: row.spu || '',
      sku: row.variant_sku || '',
      variant_code: row.variant_code || null,
      variant_options: variantOptions,
      stock_quantity: Number(row.stock_quantity || 0),
      available_quantity: Number(row.available_quantity || row.stock_quantity || 0),
      unit_cost: Number(row.cost_price || 0),
      moq: row.moq ?? null,
      pack_size: row.pack_size ?? null,
      order_step: row.order_step ?? null,
      image: row.variant_image_id || (Array.isArray(productImages) && productImages[0]) || null,
    };
  });

  return c.json({
    success: true,
    data: items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  });
});

/**
 * POST / - 创建商品
 */
app.post('/', zValidator('json', CreateProductSchema), async (c) => {
  const body = c.req.valid('json');
  const requestFingerprint = buildProductCreateRequestFingerprint(body);
  return runIdempotentCommand(c, {
    commandType: PRODUCT_CREATE_COMMAND_TYPE,
    requestFingerprint,
    mismatchMessage: '同一个幂等键不能提交不同的商品创建请求',
    inFlightMessage: '当前幂等键对应的商品创建命令仍在处理中',
    successStatus: 201,
    execute: async () => {
      const product = await createManagedProduct(c, body, {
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
