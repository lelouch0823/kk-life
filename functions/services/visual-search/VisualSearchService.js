/**
 * VisualSearchService — 销售端以图搜图与离线增量刷库统一编排服务。
 *
 * 在线搜索全链路（严格零超额顺序）：
 * 1. 开关校验（VISUAL_SEARCH_ENABLED）
 * 2. 体积（<= 1.5 MiB）与真实魔数校验（JPEG / PNG / WebP）
 * 3. 加载 R2 生效快照（若快照未就绪，在消耗任何 AI 额度前直接 503 返回）
 * 4. 计算 SHA-256 查 KV 向量缓存（命中则 0 AI 调用）
 * 5. 未命中时经 D1 原子配额硬熔断器预扣 `online` 池（达红线直接 429）
 * 6. 调 ImageEmbeddingProvider 生成 Int8 单位向量并回填 KV 缓存
 * 7. 本地 0.86ms 精确 Int8 余弦检索 Top-60 候选并回库补齐商品卡 + 非卖品隔离 + 叠加筛选
 */

import {
  decodeInt8VectorFromBase64,
  detectImageMimeFromMagicBytes,
  encodeInt8VectorToBase64,
  searchVisualSnapshot,
} from '../../../shared/utils/visual-vector.js';
import {
  expandStaticCategoryTokens,
  isNonSellableBoutiqueCategory,
  NON_SELLABLE_CATEGORY_IDS,
  NON_SELLABLE_CATEGORY_NAMES,
} from '../../../shared/utils/category-taxonomy.js';
import { chunkArray } from '../../lib/db/batch.js';
import { isMissingColumnError } from '../../lib/db/errors.js';
import { safeWaitUntil } from '../../lib/async/wait-until.js';
import { AppError, BadRequestError } from '../../lib/hono/errors.js';
import { resolveVisualSearchConfig } from './config.js';
import { hasProjectionBoutiqueVmColumn } from '../SalesCatalogPolicy.js';
import { createImageEmbeddingProvider } from './embedding-provider.js';
import { VisualSearchQuotaGuard } from './quota-guard.js';
import { R2VisualIndexStore } from './r2-index-store.js';

const MAX_VISUAL_RESULT_LIMIT = 36;
const DEFAULT_VISUAL_RESULT_LIMIT = 24;
const VISUAL_CANDIDATE_POOL_SIZE = 60;
const ENQUEUE_BATCH_CHUNK_SIZE = 40;
const DEFAULT_ENQUEUE_SCAN_LIMIT = 500;
const MAX_ENQUEUE_SCAN_LIMIT = 2000;
const DEFAULT_EMBEDDING_LEASE_MS = 120_000;
const DEFAULT_FAILED_RETRY_COOLDOWN_MS = 60_000;

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i += 1) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function buildVectorCacheKey(config, hashHex) {
  return `vsearch:vec:v1:${config.modelId}:${config.dimensions}:${hashHex}`;
}

export class VisualSearchService {
  /**
   * @param {Record<string, any>} env
   * @param {{ provider?: any, quotaGuard?: VisualSearchQuotaGuard, indexStore?: R2VisualIndexStore, now?: () => number }} [deps]
   */
  constructor(env = {}, deps = {}) {
    this.env = env;
    this.db = env?.DB || null;
    this.r2 = env?.R2_BUCKET || null;
    this.kv = env?.AI_KV || env?.KV || null;
    this.config = resolveVisualSearchConfig(env);
    this.now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    this.quotaGuard =
      deps.quotaGuard || new VisualSearchQuotaGuard(this.db, env, { now: this.now });
    this.indexStore =
      deps.indexStore ||
      new R2VisualIndexStore(this.db, this.r2, { prefix: this.config.snapshotPrefix });
    this.provider = deps.provider || createImageEmbeddingProvider(this.config, env);
  }

  /**
   * 销售端公开探测状态（不暴露内部 Neuron 与密钥明细）
   */
  async getPublicStatus() {
    if (!this.config.enabled) {
      return {
        enabled: false,
        available: false,
        reason: 'VISUAL_SEARCH_DISABLED',
        indexedImageCount: 0,
        quotaRemainingRatio: 0,
      };
    }

    const [snapshotMeta, quotaStatus] = await Promise.all([
      this.indexStore.getActiveSnapshotMeta(),
      this.quotaGuard.getDailyStatus(),
    ]);

    if (!snapshotMeta || snapshotMeta.vectorCount <= 0) {
      return {
        enabled: true,
        available: false,
        reason: 'VISUAL_SEARCH_INDEX_NOT_READY',
        indexedImageCount: 0,
        quotaRemainingRatio: quotaStatus.onlineRemainingRatio,
      };
    }

    if (
      snapshotMeta.modelId !== this.config.modelId ||
      snapshotMeta.dimensions !== this.config.dimensions
    ) {
      return {
        enabled: true,
        available: false,
        reason: 'VISUAL_INDEX_REBUILDING',
        indexedImageCount: snapshotMeta.vectorCount,
        quotaRemainingRatio: quotaStatus.onlineRemainingRatio,
      };
    }

    if (!this.provider.isConfigured()) {
      return {
        enabled: true,
        available: false,
        reason: 'VISUAL_PROVIDER_NOT_CONFIGURED',
        indexedImageCount: snapshotMeta.vectorCount,
        quotaRemainingRatio: quotaStatus.onlineRemainingRatio,
      };
    }

    if (!quotaStatus.online.available) {
      return {
        enabled: true,
        available: false,
        reason: 'DAILY_QUOTA_EXCEEDED',
        indexedImageCount: snapshotMeta.vectorCount,
        quotaRemainingRatio: 0,
        retryAfterSeconds: quotaStatus.retryAfterSeconds,
      };
    }

    return {
      enabled: true,
      available: true,
      reason: null,
      indexedImageCount: snapshotMeta.vectorCount,
      quotaRemainingRatio: quotaStatus.onlineRemainingRatio,
    };
  }

  /**
   * 管理端可观测状态面板
   */
  async getAdminStatus() {
    const [snapshotMeta, quotaStatus, queueRows, staleRow] = await Promise.all([
      this.indexStore.getActiveSnapshotMeta(),
      this.quotaGuard.getDailyStatus(),
      this.db
        ? this.db
            .prepare(
              `SELECT status, COUNT(*) AS cnt
               FROM product_image_embeddings
               WHERE model_id = ? AND dimensions = ?
               GROUP BY status`
            )
            .bind(this.config.modelId, this.config.dimensions)
            .all()
            .then((r) => r.results || [])
        : Promise.resolve([]),
      this.db
        ? this.db
            .prepare(
              `SELECT COUNT(*) AS cnt
               FROM product_image_embeddings
               WHERE status <> 'deleted'
                 AND (model_id <> ? OR dimensions <> ?)`
            )
            .bind(this.config.modelId, this.config.dimensions)
            .first()
        : Promise.resolve(null),
    ]);

    const counts = { pending: 0, ready: 0, failed: 0, deleted: 0 };
    for (const r of queueRows) {
      if (r.status in counts) counts[r.status] = Number(r.cnt || 0);
    }

    const modelVersionAligned = Boolean(
      snapshotMeta &&
        snapshotMeta.modelId === this.config.modelId &&
        snapshotMeta.dimensions === this.config.dimensions
    );

    return {
      enabled: this.config.enabled,
      provider: this.config.provider,
      providerConfigured: this.provider.isConfigured(),
      modelId: this.config.modelId,
      dimensions: this.config.dimensions,
      modelVersionAligned,
      staleModelEmbeddings: Number(staleRow?.cnt || 0),
      snapshot: snapshotMeta,
      embeddings: counts,
      quota: quotaStatus,
    };
  }

  /**
   * 在线以图搜图检索
   *
   * @param {{
   *   imageBytes: Uint8Array,
   *   filters?: {
   *     stockState?: string,
   *     brands?: string[],
   *     categories?: string[],
   *     seriesList?: string[],
   *     minPrice?: number,
   *     maxPrice?: number,
   *   },
   *   limit?: number,
   *   executionCtx?: any,
   * }} params
   */
  async searchByImage({
    imageBytes,
    filters = {},
    limit = DEFAULT_VISUAL_RESULT_LIMIT,
    executionCtx,
    quotaScope = 'online',
  }) {
    const startedAt = this.now();
    if (!this.config.enabled) {
      throw new AppError('以图搜图功能暂未开启', 503, 'VISUAL_SEARCH_DISABLED');
    }

    const bytes = imageBytes instanceof Uint8Array ? imageBytes : new Uint8Array(imageBytes || 0);
    if (bytes.byteLength === 0) {
      throw new BadRequestError('请上传要识别的商品图片');
    }
    if (bytes.byteLength > this.config.maxImageBytes) {
      throw new AppError(
        `图片体积超过上限 (${Math.round(this.config.maxImageBytes / 1024)} KB)`,
        413,
        'IMAGE_TOO_LARGE'
      );
    }

    const detectedMime = detectImageMimeFromMagicBytes(bytes);
    if (!detectedMime) {
      throw new AppError('仅支持 JPEG、PNG 或 WebP 格式图片', 400, 'INVALID_IMAGE');
    }

    // 1. 先加载 R2 生效快照并强校验模型/维度对齐（在消耗任何 AI 配额前 fail-closed，CAT-03）
    const loaded = await this.indexStore.loadActiveSnapshot({ executionCtx });
    if (!loaded || loaded.snapshot.count === 0) {
      throw new AppError('商品视觉索引尚未构建完成', 503, 'VISUAL_SEARCH_INDEX_NOT_READY');
    }
    const { meta: snapshotMeta, snapshot, edgeCacheHit } = loaded;
    if (
      snapshotMeta.modelId !== this.config.modelId ||
      snapshotMeta.dimensions !== this.config.dimensions ||
      snapshot.dimensions !== this.config.dimensions
    ) {
      throw new AppError(
        '商品视觉索引正在按新模型版本重建中，请稍后重试',
        503,
        'VISUAL_INDEX_REBUILDING'
      );
    }

    // 2. 计算图片内容 SHA-256 并检查 KV 7 天向量缓存（同图二次筛选 0 AI 消耗）
    const hashHex = await sha256Hex(bytes);
    const cacheKey = buildVectorCacheKey(this.config, hashHex);
    let queryVector = null;
    let cacheHit = false;

    if (this.kv) {
      try {
        const cachedB64 = await this.kv.get(cacheKey);
        if (cachedB64) {
          queryVector = decodeInt8VectorFromBase64(cachedB64, snapshot.dimensions);
          if (queryVector) cacheHit = true;
        }
      } catch {
        // KV 读取失败降级为重新计算
      }
    }

    // 3. 缓存未命中 -> 经 D1 原子配额硬熔断器预扣 online 额度 -> 调模型
    if (!queryVector) {
      if (!this.provider.isConfigured()) {
        throw new AppError('视觉向量服务尚未就绪', 503, 'VISUAL_PROVIDER_NOT_CONFIGURED');
      }

      const quotaRes = await this.quotaGuard.tryConsume(
        quotaScope === 'backfill' ? 'backfill' : 'online'
      );
      if (!quotaRes.allowed) {
        const quotaErr = new AppError(
          '今日以图搜图免费额度已用完，请改用拼音或关键词搜索',
          429,
          'VISUAL_SEARCH_QUOTA_EXCEEDED'
        );
        quotaErr.retryAfterSeconds = quotaRes.retryAfterSeconds;
        throw quotaErr;
      }

      if (quotaRes.reached80Pct) {
        console.warn('[VisualSearch] Daily free-tier safety quota reached 80%', {
          quotaKey: quotaRes.quotaKey,
        });
      }

      queryVector = await this.provider.embedImage(bytes, detectedMime);

      if (this.kv) {
        safeWaitUntil(
          executionCtx,
          this.kv.put(cacheKey, encodeInt8VectorToBase64(queryVector), {
            expirationTtl: this.config.vectorCacheTtlSeconds,
          }),
          'visual-search-vec-cache'
        );
      }
    }

    // 4. 全量精确 Int8 余弦点积 Top-60 候选召回
    const effectiveLimit = Math.max(1, Math.min(MAX_VISUAL_RESULT_LIMIT, Number(limit) || DEFAULT_VISUAL_RESULT_LIMIT));
    const rawMatches = searchVisualSnapshot(snapshot, queryVector, {
      limit: VISUAL_CANDIDATE_POOL_SIZE,
    });

    if (rawMatches.length === 0) {
      return {
        matches: [],
        meta: {
          cacheHit,
          edgeCacheHit,
          snapshotId: snapshotMeta.snapshotId,
          indexedImages: snapshotMeta.vectorCount,
          totalMatched: 0,
          latencyMs: Math.max(0, this.now() - startedAt),
        },
      };
    }

    // 5. 经 D1 回查候选商品（仅占 1 个 json_each(?) 绑定参数）并强加非卖品隔离 + 叠加筛选
    const filteredProducts = await this._hydrateAndFilterCandidates(rawMatches, filters);
    const matches = filteredProducts.slice(0, effectiveLimit);

    return {
      matches,
      meta: {
        cacheHit,
        edgeCacheHit,
        snapshotId: snapshotMeta.snapshotId,
        indexedImages: snapshotMeta.vectorCount,
        totalMatched: filteredProducts.length,
        latencyMs: Math.max(0, this.now() - startedAt),
      },
    };
  }

  /**
   * 回查并过滤候选商品，保持视觉相似度降序
   */
  async _hydrateAndFilterCandidates(rawMatches, filters = {}) {
    if (!this.db || rawMatches.length === 0) return [];
    const candidateIdsJson = JSON.stringify(rawMatches.map((m) => m.productId));
    const normalizedStatus = String(filters.status || '').trim().toLowerCase();

    const where = ['p.id IN (SELECT value FROM json_each(?))'];
    if (normalizedStatus === 'archived') {
      where.push('COALESCE(pp.active_variant_count, 0) = 0');
    } else if (normalizedStatus !== 'all') {
      where.push('COALESCE(pp.active_variant_count, 0) > 0');
    }
    const params = [candidateIdsJson];

    // 强隔离专柜非卖品与演示类（主分类字段 + 多对多 product_categories 双重隔离，json_each 压缩为固定 2 参数）
    const nonSellableNamesJson = JSON.stringify(NON_SELLABLE_CATEGORY_NAMES);
    const nonSellableIdsJson = JSON.stringify(NON_SELLABLE_CATEGORY_IDS);
    where.push("COALESCE(p.category, '') NOT IN (SELECT value FROM json_each(?))");
    params.push(nonSellableNamesJson);
    where.push(
      'NOT EXISTS (SELECT 1 FROM product_categories pc_ex WHERE pc_ex.product_id = p.id AND pc_ex.category_id IN (SELECT value FROM json_each(?)))'
    );
    params.push(nonSellableIdsJson);

    // 库存态过滤（视觉搜图默认全在售 all，避免拍到门店样品无现货时搜不到）
    const stockState = String(filters.stockState || 'all').trim().toLowerCase();
    if (stockState === 'in_stock') {
      where.push('COALESCE(pp.total_available, 0) > 0');
    } else if (stockState === 'out_of_stock') {
      where.push('COALESCE(pp.total_available, 0) <= 0');
    } else if (stockState === 'low_stock') {
      where.push(
        'COALESCE(pp.total_available, 0) > 0 AND COALESCE(pp.total_available, 0) <= COALESCE(pp.min_alert_threshold, 10)'
      );
    }

    // 品牌叠加筛选（json_each 单参数）
    const brands = Array.isArray(filters.brands) ? filters.brands.filter(Boolean) : [];
    if (brands.length > 0) {
      where.push('p.brand IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(brands));
    }

    // 系列叠加筛选（json_each 单参数）
    const seriesList = Array.isArray(filters.seriesList) ? filters.seriesList.filter(Boolean) : [];
    if (seriesList.length > 0) {
      where.push('p.series IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(seriesList));
    }

    // 品类叠加筛选（复用权威品类树展开 + 多对多 product_categories，json_each 最多占 2 参数）
    const categories = Array.isArray(filters.categories) ? filters.categories.filter(Boolean) : [];
    if (categories.length > 0) {
      const expanded = expandStaticCategoryTokens(categories);
      const nameList = expanded.names.length > 0 ? expanded.names : categories;
      const catOr = ['p.category IN (SELECT value FROM json_each(?))'];
      params.push(JSON.stringify(nameList));
      if (expanded.ids.length > 0) {
        catOr.push(
          'EXISTS (SELECT 1 FROM product_categories pc WHERE pc.product_id = p.id AND pc.category_id IN (SELECT value FROM json_each(?)))'
        );
        params.push(JSON.stringify(expanded.ids));
      }
      where.push(`(${catOr.join(' OR ')})`);
    }

    // 价格区间叠加筛选
    if (filters.minPrice !== undefined && Number.isFinite(Number(filters.minPrice))) {
      where.push('COALESCE(pp.min_price, 0) >= ?');
      params.push(Number(filters.minPrice));
    }
    if (filters.maxPrice !== undefined && Number.isFinite(Number(filters.maxPrice))) {
      where.push('COALESCE(pp.min_price, 0) > 0 AND COALESCE(pp.min_price, 0) <= ?');
      params.push(Number(filters.maxPrice));
    }

    const { results } = await this.db
      .prepare(
        `SELECT p.id, p.name, p.brand, p.series, p.category, p.spu, p.currency, p.images,
                CASE WHEN COALESCE(pp.active_variant_count, 0) > 0 THEN 'active' ELSE 'archived' END AS status,
                pp.min_price AS price, pp.total_available AS available_quantity
         FROM products p
         JOIN product_projection pp ON pp.product_id = p.id
         WHERE ${where.join(' AND ')}`
      )
      .bind(...params)
      .all();

    const rowById = new Map((results || []).map((r) => [r.id, r]));
    const ordered = [];
    for (const match of rawMatches) {
      const row = rowById.get(match.productId);
      if (!row || isNonSellableBoutiqueCategory(row.category)) continue;
      ordered.push({
        productRow: row,
        visualMatch: {
          similarity: match.similarity,
          tier: match.tier,
          matchedFileId: match.matchedFileId,
        },
      });
    }
    return ordered;
  }

  /**
   * 扫描缺失向量记录的在售站内商品图片并写入 pending 队列（幂等），同时对账离线 SQL 换图残留：
   * - 仅收录 files 表有效且非外链（非 http/https）的站内 R2 图；
   * - 自动将已不再被任何在售商品引用或已软删的嵌入行标记为 deleted；
   * - 自动检测 files.content_hash 变更并重置为 pending 重新编码。
   */
  async enqueueMissingSellableImages({ limit = DEFAULT_ENQUEUE_SCAN_LIMIT } = {}) {
    if (!this.db) return { enqueued: 0, pruned: 0, invalidated: 0, modelReset: 0 };
    const nowMs = this.now();
    const safeProductLimit = Math.max(
      1,
      Math.min(MAX_ENQUEUE_SCAN_LIMIT, Number(limit) || DEFAULT_ENQUEUE_SCAN_LIMIT)
    );
    const nonSellableNamesJson = JSON.stringify(NON_SELLABLE_CATEGORY_NAMES);
    const nonSellableIdsJson = JSON.stringify(NON_SELLABLE_CATEGORY_IDS);

    // 1. 离线 SQL 换图对账：一次物化有效在售站内文件集，将 O(M×N×K) 相关子查询降为 O(N×K + M)
    const hasBoutiqueVmCol = await hasProjectionBoutiqueVmColumn(this.db);
    const pruneBoutiqueFastGuard = hasBoutiqueVmCol ? 'AND pp.is_boutique_vm = 0\n             ' : '';
    const pruneRes = await this.db
      .prepare(
        `WITH valid_sellable_files AS MATERIALIZED (
           SELECT DISTINCT CAST(j.value AS TEXT) AS file_id
           FROM products p
           JOIN product_projection pp ON pp.product_id = p.id
           JOIN json_each(p.images) j
           JOIN files f ON f.id = CAST(j.value AS TEXT)
           WHERE json_valid(p.images)
             AND pp.active_variant_count > 0
             ${pruneBoutiqueFastGuard}AND COALESCE(p.category, '') NOT IN (SELECT value FROM json_each(?))
             AND NOT EXISTS (
               SELECT 1
               FROM product_categories pc_ex
               WHERE pc_ex.product_id = p.id
                 AND pc_ex.category_id IN (SELECT value FROM json_each(?))
             )
             AND f.is_deleted = 0
             AND COALESCE(f.storage_key, '') <> ''
             AND LOWER(f.storage_key) NOT LIKE 'http://%'
             AND LOWER(f.storage_key) NOT LIKE 'https://%'
         )
         UPDATE product_image_embeddings
         SET status = 'deleted', updated_at = ?
         WHERE status <> 'deleted'
           AND file_id NOT IN (SELECT file_id FROM valid_sellable_files)`
      )
      .bind(nonSellableNamesJson, nonSellableIdsJson, nowMs)
      .run();
    const pruned = Number(pruneRes?.meta?.changes || 0);

    // 1.5 模型/维度蓝绿升级对账：旧模型/旧维度行自动重置为 pending 重算（同时不熄火旧生效快照）
    let modelReset = 0;
    try {
      const resetRes = await this.db
        .prepare(
          `UPDATE product_image_embeddings
           SET status = 'pending',
               model_id = ?,
               dimensions = ?,
               vector_int8 = NULL,
               retry_count = 0,
               error_message = NULL,
               leased_by = NULL,
               lease_until = NULL,
               updated_at = ?
           WHERE status <> 'deleted'
             AND (model_id <> ? OR dimensions <> ?)`
        )
        .bind(
          this.config.modelId,
          this.config.dimensions,
          nowMs,
          this.config.modelId,
          this.config.dimensions
        )
        .run();
      modelReset = Number(resetRes?.meta?.changes || 0);
    } catch (err) {
      if (!isMissingColumnError(err, ['leased_by', 'lease_until'])) throw err;
      const resetRes = await this.db
        .prepare(
          `UPDATE product_image_embeddings
           SET status = 'pending',
               model_id = ?,
               dimensions = ?,
               vector_int8 = NULL,
               retry_count = 0,
               error_message = NULL,
               updated_at = ?
           WHERE status <> 'deleted'
             AND (model_id <> ? OR dimensions <> ?)`
        )
        .bind(
          this.config.modelId,
          this.config.dimensions,
          nowMs,
          this.config.modelId,
          this.config.dimensions
        )
        .run();
      modelReset = Number(resetRes?.meta?.changes || 0);
    }

    // 2. 离线原地替换文件内容的对账：files.content_hash 变更时重置为 pending（兼容无 content_hash 列的精简夹具）
    let invalidated = 0;
    try {
      const invRes = await this.db
        .prepare(
          `UPDATE product_image_embeddings
           SET status = 'pending',
               vector_int8 = NULL,
               retry_count = 0,
               error_message = NULL,
               updated_at = ?
           WHERE status = 'ready'
             AND content_hash <> ''
             AND EXISTS (
               SELECT 1
               FROM files f
               WHERE f.id = product_image_embeddings.file_id
                 AND f.is_deleted = 0
                 AND LENGTH(TRIM(COALESCE(f.content_hash, ''))) = 64
                 AND LOWER(TRIM(f.content_hash)) NOT GLOB '*[^0-9a-f]*'
                 AND LOWER(TRIM(f.content_hash)) <> LOWER(product_image_embeddings.content_hash)
             )`
        )
        .bind(nowMs)
        .run();
      invalidated = Number(invRes?.meta?.changes || 0);
    } catch {
      // 忽略精简测试库缺少 files.content_hash 列
    }

    // 3. 扫描在售商品关联的全部有效站内 R2 图，同 file_id 仅存 1 行（主图优先）
    const { results: imageRows } = await this.db
      .prepare(
        `SELECT p.id AS product_id,
                j.value AS file_id,
                MAX(CASE WHEN CAST(j.key AS INTEGER) = 0 THEN 1 ELSE 0 END) AS is_primary
         FROM (
           SELECT p.id, p.images, p.updated_at
           FROM products p
           JOIN product_projection pp ON pp.product_id = p.id
           WHERE pp.active_variant_count > 0
             AND COALESCE(p.category, '') NOT IN (SELECT value FROM json_each(?))
             AND NOT EXISTS (
               SELECT 1
               FROM product_categories pc_ex
               WHERE pc_ex.product_id = p.id
                 AND pc_ex.category_id IN (SELECT value FROM json_each(?))
             )
             AND p.images IS NOT NULL
             AND p.images <> '[]'
           ORDER BY p.updated_at DESC
           LIMIT ?
         ) p
         JOIN json_each(p.images) j
         JOIN files f ON f.id = j.value AND f.is_deleted = 0
         WHERE json_valid(p.images)
           AND COALESCE(f.storage_key, '') <> ''
           AND LOWER(f.storage_key) NOT LIKE 'http://%'
           AND LOWER(f.storage_key) NOT LIKE 'https://%'
         GROUP BY p.id, j.value`
      )
      .bind(nonSellableNamesJson, nonSellableIdsJson, safeProductLimit)
      .all();

    const byFileId = new Map();
    for (const row of imageRows || []) {
      const normalizedId = String(row.file_id || '').trim();
      if (!normalizedId) continue;
      const isPrimary = Number(row.is_primary || 0) === 1 ? 1 : 0;
      const existing = byFileId.get(normalizedId);
      if (!existing) {
        byFileId.set(normalizedId, {
          fileId: normalizedId,
          productId: row.product_id,
          isPrimary,
        });
      } else if (isPrimary > existing.isPrimary) {
        existing.isPrimary = 1;
        existing.productId = row.product_id;
      }
    }

    const pendingPairs = Array.from(byFileId.values());
    if (pendingPairs.length === 0) {
      return { enqueued: 0, pruned, invalidated, modelReset };
    }

    let enqueued = 0;
    for (const chunk of chunkArray(pendingPairs, ENQUEUE_BATCH_CHUNK_SIZE)) {
      const stmts = chunk.map((item) =>
        this.db
          .prepare(
            `INSERT INTO product_image_embeddings (
               file_id, product_id, is_primary, content_hash, model_id, dimensions, status, updated_at
             ) VALUES (?, ?, ?, '', ?, ?, 'pending', ?)
             ON CONFLICT(file_id) DO UPDATE SET
               product_id = excluded.product_id,
               is_primary = excluded.is_primary,
               model_id = excluded.model_id,
               dimensions = excluded.dimensions,
               status = 'pending',
               vector_int8 = NULL,
               retry_count = 0,
               error_message = NULL,
               updated_at = excluded.updated_at
             WHERE product_image_embeddings.status = 'deleted'`
          )
          .bind(
            item.fileId,
            item.productId,
            item.isPrimary,
            this.config.modelId,
            this.config.dimensions,
            nowMs
          )
      );
      const batchRes = await this.db.batch(stmts);
      for (const r of batchRes || []) {
        enqueued += Number(r?.meta?.changes || 0);
      }
    }
    return { enqueued, pruned, invalidated, modelReset };
  }

  /**
   * 原子认领待编码图片（严格使用 0123_ leased_by + lease_until 配合既有 status IN ('pending', 'failed')，
   * 绝不写入非法 status='processing'；激活 status='failed' 冷却退避重试）
   * @private
   */
  async _claimPendingBatch({ safeLimit, workerId, leaseMs, failedRetryCooldownMs }) {
    const nowMs = this.now();
    const leaseUntil = nowMs + leaseMs;
    const retryBeforeTs = nowMs - failedRetryCooldownMs;

    let supportsLeaseColumns = true;
    let candidates = [];
    try {
      const { results } = await this.db
        .prepare(
          `SELECT pie.file_id, pie.product_id, pie.is_primary, pie.content_hash,
                  pie.status, pie.retry_count,
                  f.storage_key AS file_storage_key
           FROM product_image_embeddings pie
           LEFT JOIN files f ON f.id = pie.file_id AND f.is_deleted = 0
           WHERE pie.status IN ('pending', 'failed')
             AND (
               pie.status = 'pending'
               OR (pie.status = 'failed' AND pie.retry_count < 3 AND pie.updated_at <= ?)
             )
             AND pie.retry_count < 3
             AND (pie.lease_until IS NULL OR pie.lease_until <= ?)
           ORDER BY pie.is_primary DESC, pie.updated_at ASC
           LIMIT ?`
        )
        .bind(retryBeforeTs, nowMs, safeLimit)
        .all();
      candidates = results || [];
    } catch (err) {
      if (!isMissingColumnError(err, ['leased_by', 'lease_until'])) throw err;
      supportsLeaseColumns = false;
      const { results } = await this.db
        .prepare(
          `SELECT pie.file_id, pie.product_id, pie.is_primary, pie.content_hash,
                  pie.status, pie.retry_count,
                  f.storage_key AS file_storage_key
           FROM product_image_embeddings pie
           LEFT JOIN files f ON f.id = pie.file_id AND f.is_deleted = 0
           WHERE pie.status IN ('pending', 'failed')
             AND (
               pie.status = 'pending'
               OR (pie.status = 'failed' AND pie.retry_count < 3 AND pie.updated_at <= ?)
             )
             AND pie.retry_count < 3
           ORDER BY pie.is_primary DESC, pie.updated_at ASC
           LIMIT ?`
        )
        .bind(retryBeforeTs, safeLimit)
        .all();
      candidates = results || [];
    }

    if (!supportsLeaseColumns || candidates.length === 0) {
      return { claimedRows: candidates, supportsLeaseColumns };
    }

    const claimStatements = candidates.map((row) =>
      this.db
        .prepare(
          `UPDATE product_image_embeddings
           SET leased_by = ?, lease_until = ?
           WHERE file_id = ?
             AND (
               status = 'pending'
               OR (status = 'failed' AND retry_count < 3 AND updated_at <= ?)
             )
             AND retry_count < 3
             AND (lease_until IS NULL OR lease_until <= ?)`
        )
        .bind(workerId, leaseUntil, row.file_id, retryBeforeTs, nowMs)
    );

    const claimResults = await this.db.batch(claimStatements);
    const claimedRows = [];
    for (let i = 0; i < candidates.length; i += 1) {
      if (Number(claimResults?.[i]?.meta?.changes || 0) === 1) {
        claimedRows.push(candidates[i]);
      }
    }
    return { claimedRows, supportsLeaseColumns };
  }

  /**
   * 释放本 worker 未消耗完毕的租约
   * @private
   */
  async _releaseWorkerLeases(workerId, supportsLeaseColumns) {
    if (!supportsLeaseColumns || !workerId || !this.db) return;
    try {
      await this.db
        .prepare(
          `UPDATE product_image_embeddings
           SET leased_by = NULL, lease_until = NULL
           WHERE leased_by = ?
             AND status IN ('pending', 'failed')`
        )
        .bind(workerId)
        .run();
    } catch {
      // ignore lease cleanup errors
    }
  }

  /**
   * 更新单条嵌入状态并清空租约
   * @private
   */
  async _markEmbeddingFailure(fileId, message, { retryCount = null, supportsLeaseColumns = true } = {}) {
    const safeMsg = String(message || 'Embedding failed').slice(0, 200);
    const leaseResetSql = supportsLeaseColumns ? ', leased_by = NULL, lease_until = NULL' : '';
    if (retryCount !== null) {
      await this.db
        .prepare(
          `UPDATE product_image_embeddings
           SET status = 'failed', error_message = ?, retry_count = ?, updated_at = ?${leaseResetSql}
           WHERE file_id = ?`
        )
        .bind(safeMsg, retryCount, this.now(), fileId)
        .run();
      return;
    }
    await this.db
      .prepare(
        `UPDATE product_image_embeddings
         SET status = 'failed', error_message = ?, retry_count = retry_count + 1, updated_at = ?${leaseResetSql}
         WHERE file_id = ?`
      )
      .bind(safeMsg, this.now(), fileId)
      .run();
  }

  /**
   * 在 backfill 安全配额池内批量编码 pending/可重试 failed 图片并在内容指纹变化时原子发布新 R2 快照
   *
   * @param {{ maxItems?: number, skipQuotaForInitBurst?: boolean, leaseMs?: number, failedRetryCooldownMs?: number }} [opts]
   */
  async syncPendingBatch({
    maxItems = 30,
    skipQuotaForInitBurst = false,
    leaseMs = DEFAULT_EMBEDDING_LEASE_MS,
    failedRetryCooldownMs = DEFAULT_FAILED_RETRY_COOLDOWN_MS,
  } = {}) {
    if (!this.db || !this.r2) {
      return {
        processed: 0,
        reused: 0,
        failed: 0,
        quotaExhausted: false,
        snapshotPublished: false,
      };
    }
    if (!this.provider.isConfigured()) {
      return {
        processed: 0,
        reused: 0,
        failed: 0,
        quotaExhausted: false,
        snapshotPublished: false,
        reason: 'VISUAL_PROVIDER_NOT_CONFIGURED',
      };
    }

    const syncStartedAt = this.now();
    const safeLimit = Math.max(1, Math.min(100, Number(maxItems) || 30));
    const workerId = crypto.randomUUID();
    const { claimedRows, supportsLeaseColumns } = await this._claimPendingBatch({
      safeLimit,
      workerId,
      leaseMs,
      failedRetryCooldownMs,
    });

    let processed = 0;
    let reused = 0;
    let failed = 0;
    let quotaExhausted = false;
    const leaseResetSql = supportsLeaseColumns ? ', leased_by = NULL, lease_until = NULL' : '';

    try {
      for (const row of claimedRows) {
        const storageKey = row.file_storage_key || row.file_id;
        const r2Obj = await this.r2.get(storageKey);
        if (!r2Obj) {
          await this._markEmbeddingFailure(row.file_id, 'R2 object not found', {
            supportsLeaseColumns,
          });
          failed += 1;
          continue;
        }

        // CAT-03：读取 R2 正文前先校验对象大小，防止大图触发 Workers OOM
        const objectSize = Number(r2Obj.size);
        if (Number.isFinite(objectSize) && objectSize > this.config.maxImageBytes) {
          await r2Obj.body?.cancel?.().catch(() => {});
          await this._markEmbeddingFailure(
            row.file_id,
            `R2 image size (${objectSize}) exceeds maxImageBytes (${this.config.maxImageBytes})`,
            { retryCount: 3, supportsLeaseColumns }
          );
          failed += 1;
          continue;
        }

        const bytes = new Uint8Array(await r2Obj.arrayBuffer());
        if (bytes.byteLength > this.config.maxImageBytes) {
          await this._markEmbeddingFailure(
            row.file_id,
            `Image size (${bytes.byteLength}) exceeds maxImageBytes (${this.config.maxImageBytes})`,
            { retryCount: 3, supportsLeaseColumns }
          );
          failed += 1;
          continue;
        }

        const mime = detectImageMimeFromMagicBytes(bytes);
        if (!mime) {
          await this._markEmbeddingFailure(row.file_id, 'Unsupported image format', {
            retryCount: 3,
            supportsLeaseColumns,
          });
          failed += 1;
          continue;
        }

        // CAS 内容去重：若库中已有相同 content_hash + model_id + dimensions 的 ready 向量，0 AI 消耗直接复用
        const hashHex = await sha256Hex(bytes);
        const cachedEmbed = await this.db
          .prepare(
            `SELECT vector_int8
             FROM product_image_embeddings
             WHERE content_hash = ?
               AND model_id = ?
               AND dimensions = ?
               AND status = 'ready'
               AND vector_int8 IS NOT NULL
             LIMIT 1`
          )
          .bind(hashHex, this.config.modelId, this.config.dimensions)
          .first();

        if (cachedEmbed?.vector_int8) {
          await this.db
            .prepare(
              `UPDATE product_image_embeddings
               SET content_hash = ?,
                   model_id = ?,
                   dimensions = ?,
                   vector_int8 = ?,
                   status = 'ready',
                   error_message = NULL,
                   updated_at = ?${leaseResetSql}
               WHERE file_id = ?`
            )
            .bind(
              hashHex,
              this.config.modelId,
              this.config.dimensions,
              cachedEmbed.vector_int8,
              this.now(),
              row.file_id
            )
            .run();
          processed += 1;
          reused += 1;
          continue;
        }

        if (!skipQuotaForInitBurst) {
          const quotaRes = await this.quotaGuard.tryConsume('backfill');
          if (!quotaRes.allowed) {
            quotaExhausted = true;
            break;
          }
        }

        try {
          const vecInt8 = await this.provider.embedImage(bytes, mime);
          const vecUint8 = new Uint8Array(vecInt8.buffer, vecInt8.byteOffset, vecInt8.byteLength);
          await this.db
            .prepare(
              `UPDATE product_image_embeddings
               SET content_hash = ?,
                   model_id = ?,
                   dimensions = ?,
                   vector_int8 = ?,
                   status = 'ready',
                   error_message = NULL,
                   updated_at = ?${leaseResetSql}
               WHERE file_id = ?`
            )
            .bind(
              hashHex,
              this.config.modelId,
              this.config.dimensions,
              vecUint8,
              this.now(),
              row.file_id
            )
            .run();
          processed += 1;
        } catch (err) {
          await this._markEmbeddingFailure(row.file_id, err?.message || 'Embedding failed', {
            supportsLeaseColumns,
          });
          failed += 1;
        }
      }
    } finally {
      await this._releaseWorkerLeases(workerId, supportsLeaseColumns);
    }

    // 仅清理 syncStartedAt 之前的 deleted 墓碑，防止删掉并发刚重新入队的行（CAT-03 TOCTOU 修复）
    const deletedRow = await this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM product_image_embeddings WHERE status = 'deleted' AND updated_at <= ?"
      )
      .bind(syncStartedAt)
      .first();
    const deletedCount = Number(deletedRow?.cnt || 0);

    const activeMeta = await this.indexStore.getActiveSnapshotMeta();
    const modelVersionMismatch = Boolean(
      activeMeta &&
        (activeMeta.modelId !== this.config.modelId ||
          activeMeta.dimensions !== this.config.dimensions)
    );
    const mustAttemptPublish =
      processed > 0 || deletedCount > 0 || !activeMeta || modelVersionMismatch;

    let snapshot = null;
    let shouldDeactivate = false;
    let shouldCleanDeleted = deletedCount > 0 && mustAttemptPublish;

    if (mustAttemptPublish) {
      // 已明确需要尝试发布时直接执行 publishSnapshotFromReadyEmbeddings，避免连续跑两遍全量向量 SQL
      snapshot = await this.indexStore.publishSnapshotFromReadyEmbeddings({
        modelId: this.config.modelId,
        dimensions: this.config.dimensions,
        now: this.now(),
      });
      if (!snapshot && activeMeta) {
        shouldDeactivate = true;
      }
    } else {
      // 无本地变更且存在匹配模型快照时，仅做轻量摘要指纹漂移检测
      const { count: publishableCount, contentFingerprint } =
        await this.indexStore.getPublishableSummary({
          modelId: this.config.modelId,
          dimensions: this.config.dimensions,
        });
      const fingerprintDrifted = Boolean(
        activeMeta &&
          publishableCount > 0 &&
          (publishableCount !== activeMeta.vectorCount ||
            (contentFingerprint &&
              activeMeta.contentFingerprint &&
              contentFingerprint !== activeMeta.contentFingerprint))
      );
      if (fingerprintDrifted) {
        snapshot = await this.indexStore.publishSnapshotFromReadyEmbeddings({
          modelId: this.config.modelId,
          dimensions: this.config.dimensions,
          now: this.now(),
        });
        shouldCleanDeleted = deletedCount > 0;
      }
    }

    if (shouldDeactivate && activeMeta) {
      // 蓝绿护栏：若当前模型仍有 pending 队列正在重建，绝不提前熄火旧快照；
      // 仅当整个商品库已无任何待建/就绪向量时才失活旧快照
      const remainingPendingRow = await this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM product_image_embeddings
           WHERE status = 'pending'
             AND model_id = ?
             AND dimensions = ?`
        )
        .bind(this.config.modelId, this.config.dimensions)
        .first();
      const remainingPending = Number(remainingPendingRow?.cnt || 0);
      if (remainingPending === 0) {
        await this.db
          .prepare('UPDATE visual_search_snapshots SET is_active = 0 WHERE is_active = 1')
          .run();
      }
    }

    if (shouldCleanDeleted) {
      await this.db
        .prepare("DELETE FROM product_image_embeddings WHERE status = 'deleted' AND updated_at <= ?")
        .bind(syncStartedAt)
        .run();
    }

    return {
      processed,
      reused,
      failed,
      deletedCleaned: deletedCount,
      quotaExhausted,
      snapshotPublished: Boolean(snapshot),
      snapshot,
    };
  }
}
