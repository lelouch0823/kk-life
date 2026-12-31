/**
 * ProcurementAdviceService — 海外买手店「动态采购意见卡」领域编排服务
 *
 * 组成：
 * 1. 内部确定性补货基线（零大模型）：近 30/60 天全站与门店动销、在手/预留/可用、在途采购、
 *    未满足订单需求、季节气候系数与 MOQ 约束，全部来自 shared/utils/procurement-baseline.js 纯计算；
 * 2. 海外跨语种一手情报（en/ja/fr）：白名单关注源（D1 procurement_intel_sources）+ 可选外部搜索 Provider，
 *    统一经 SSRF/HTTPS/manual redirect/硬超时安全抓取，LLM 提炼后执行代码级 `sourceUrl` 精确溯源硬校验，
 *    结果写 KV 缓存（默认 6h），命中缓存仍做溯源复核；
 * 3. 静默降级红线：任何抓取失败、搜索失败、AI 未配置、LLM 超时或返回解析失败、溯源全部拦截，
 *    一律在情报层内部捕获并返回 `intelStatus: 'unavailable' | 'degraded'` 与完整 `baseline`，绝不抛 5xx 阻塞采购审批。
 *
 * 安全约束：
 * - 发往外部 LLM 的 prompt 只含公开商品目录字段，绝不包含 `cost_price` / 历史采购价等内部机密成本；
 * - 绝不使用模块级跨请求 Promise 缓存（仅使用绑定 KV 缓存与单次请求内局部变量）。
 */

import { BadRequestError, NotFoundError } from '../lib/hono/errors.js';
import { parseJsonObject } from '../api/utils/json.js';
import { assertSafeExternalUrl } from '../lib/hono/_shared/url-security.js';
import { createAIConfigService } from './AIConfigService.js';
import { callAI } from '../ai/provider-client.js';
import { ProcurementIntelSourceRepository } from '../repositories/ProcurementIntelSourceRepository.js';
import {
  computeProcurementBaseline,
} from '../../shared/utils/procurement-baseline.js';
import {
  buildProcurementIntelCacheKey,
  normalizeProvenanceUrl,
  validateIntelProvenance,
} from '../../shared/utils/procurement-intel.js';
import {
  fetchIntelSourcePage,
  createProcurementSearchProvider,
  DEFAULT_INTEL_FETCH_TIMEOUT_MS,
} from './procurement-intel/intel-source-fetcher.js';
import {
  buildIntelExtractionMessages,
  extractJsonItemsFromText,
} from './procurement-intel/intel-prompt.js';
import {
  PREORDER_LEAD_TIME_SETTING_KEY,
  DEFAULT_LEAD_TIME_DAYS,
  LEAD_TIME_MIN_DAYS,
  LEAD_TIME_MAX_DAYS,
  isMissingTableError,
  parseSettingPositiveInt,
} from './_shared/procurement-settings.js';

export const DEFAULT_INTEL_TARGET_COVERAGE_DAYS = 21;
export const DEFAULT_INTEL_CACHE_TTL_SECONDS = 21600;
export const DEFAULT_INTEL_LLM_TIMEOUT_MS = 9000;
export const MAX_WHITELIST_SOURCES = 4;
export const MAX_FETCH_URLS_PER_REQUEST = 4;
export const MAX_SEARCH_SUPPLEMENT_URLS = 2;
export const NEGATIVE_INTEL_CACHE_TTL_SECONDS = 180;
export const REFRESH_COOLDOWN_MS = 30_000;

const DAY_MS = 86_400_000;
const CHUNK_SIZE = 50;
const CN_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i += 1) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function buildUnavailableIntel({
  reasonCode,
  cacheTtlSeconds,
  timestamp,
  sourcesChecked = 0,
  sourcesSucceeded = 0,
  sourcesFailed = 0,
  sourceUrls = [],
  provenanceDroppedCount = 0,
  cacheHit = false,
}) {
  return {
    intelStatus: 'unavailable',
    items: [],
    reasonCode,
    provenanceDroppedCount,
    sourceUrls,
    sourcesChecked,
    sourcesSucceeded,
    sourcesFailed,
    cacheHit,
    cacheTtlSeconds,
    fetchedAt: timestamp,
  };
}

export class ProcurementAdviceService {
  constructor(db, deps = {}) {
    this.db = db;
    this.deps = deps || {};
    this.now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    this.fetchImpl = deps.fetchImpl || fetch;
    this.sourceRepo = deps.sourceRepo || new ProcurementIntelSourceRepository(db);
    this.kv = deps.kv !== undefined ? deps.kv : undefined;
    this.aiCaller =
      deps.aiCaller ||
      ((messages, envArg, signal) => callAI(messages, [], envArg, { signal }));
  }

  // ───────────────────────────────────────────────────────────────────────
  // 目标解析与基线数据查询
  // ───────────────────────────────────────────────────────────────────────

  async _resolveTarget({ productId = null, variantId = null } = {}) {
    if (variantId) {
      const row = await this.db
        .prepare(
          `SELECT pv.id AS variant_id, pv.product_id, pv.sku, pv.moq, pv.order_step, pv.pack_size,
                  pv.options_values, pv.status AS variant_status,
                  p.name AS product_name, p.brand, p.series, p.category
           FROM product_variants pv
           JOIN products p ON p.id = pv.product_id
           WHERE pv.id = ?
           LIMIT 1`
        )
        .bind(String(variantId))
        .first();
      if (!row) throw new NotFoundError('目标商品规格不存在');
      if (productId && String(productId) !== String(row.product_id)) {
        throw new BadRequestError('variantId 与 productId 不匹配');
      }
      return {
        productId: row.product_id,
        variantId: row.variant_id,
        variantIds: [row.variant_id],
        isProductAggregate: false,
        productName: row.product_name || '',
        sku: row.sku || '',
        brand: row.brand || '',
        series: row.series || '',
        category: row.category || '',
        variantOptions: parseJsonObject(row.options_values, {}),
        moq: Number(row.moq || 1),
        orderStep: Number(row.order_step || 1),
        packSize: Number(row.pack_size || 1),
      };
    }

    const product = await this.db
      .prepare('SELECT id, name, brand, series, category FROM products WHERE id = ? LIMIT 1')
      .bind(String(productId))
      .first();
    if (!product) throw new NotFoundError('目标商品不存在');

    const { results: variants = [] } = await this.db
      .prepare(
        `SELECT id, sku, moq, order_step, pack_size, options_values
         FROM product_variants
         WHERE product_id = ? AND status = 'active'
         ORDER BY created_at ASC, id ASC
         LIMIT 20`
      )
      .bind(String(productId))
      .all();

    const list = variants || [];
    const first = list[0] || null;
    return {
      productId: product.id,
      variantId: first?.id || null,
      variantIds: list.map((v) => v.id).filter(Boolean),
      isProductAggregate: list.length > 1,
      productName: product.name || '',
      sku: first?.sku || '',
      brand: product.brand || '',
      series: product.series || '',
      category: product.category || '',
      variantOptions: parseJsonObject(first?.options_values, {}),
      moq: first ? Number(first.moq || 1) : 1,
      orderStep: first ? Number(first.order_step || 1) : 1,
      packSize: first ? Number(first.pack_size || 1) : 1,
    };
  }

  async _sumChunks(variantIds, buildQuery) {
    const ids = [...new Set((variantIds || []).filter(Boolean))];
    if (ids.length === 0) return [];
    const out = [];
    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
      const chunk = ids.slice(i, i + CHUNK_SIZE);
      out.push(...(await buildQuery(JSON.stringify(chunk))));
    }
    return out;
  }

  async _loadSystemSettingNumber(key, fallback, min, max) {
    try {
      const row = await this.db
        .prepare('SELECT "value" FROM SystemSettings WHERE "key" = ? LIMIT 1')
        .bind(key)
        .first();
      return parseSettingPositiveInt(row?.value, fallback, min, max);
    } catch (error) {
      if (isMissingTableError(error)) return fallback;
      throw error;
    }
  }

  async _collectBaselineData(target, storeId = null) {
    const nowMs = this.now();
    const month = new Date(nowMs + CN_TZ_OFFSET_MS).getUTCMonth() + 1;
    const cutoff30 = nowMs - 30 * DAY_MS;
    const cutoff60 = nowMs - 60 * DAY_MS;
    const variantIds = target.variantIds || [];

    const [leadTimeDays, targetCoverageDays] = await Promise.all([
      this._loadSystemSettingNumber(
        PREORDER_LEAD_TIME_SETTING_KEY,
        DEFAULT_LEAD_TIME_DAYS,
        LEAD_TIME_MIN_DAYS,
        LEAD_TIME_MAX_DAYS
      ),
      this._loadSystemSettingNumber('procurement.target_coverage_days', DEFAULT_INTEL_TARGET_COVERAGE_DAYS, 7, 120),
    ]);

    if (variantIds.length === 0) {
      return computeProcurementBaseline({
        onHand: 0,
        reserved: 0,
        inTransitQty: 0,
        totalDemand: 0,
        sold30dGlobal: 0,
        sold60dGlobal: 0,
        sold30dStore: storeId ? 0 : null,
        sold60dStore: storeId ? 0 : null,
        hasStoreContext: Boolean(storeId),
        month,
        leadTimeDays,
        targetCoverageDays,
        category: target.category,
        name: target.productName,
        brand: target.brand,
        moq: target.moq,
        orderStep: target.orderStep,
        packSize: target.packSize,
      });
    }

    const safeQuery = async (sql, params) => {
      try {
        const { results = [] } = await this.db.prepare(sql).bind(...params).all();
        return results || [];
      } catch (error) {
        if (isMissingTableError(error)) return [];
        throw error;
      }
    };

    // 1. 现货在手与预留（PK 点查变体集合，不用全表扫）
    const invRows = await this._sumChunks(variantIds, (jsonChunk) =>
      safeQuery(
        `SELECT pv.id AS vid, COALESCE(ib.on_hand, pv.stock_quantity, 0) AS on_hand, COALESCE(ib.reserved, 0) AS reserved
         FROM product_variants pv
         LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
         WHERE pv.id IN (SELECT value FROM json_each(?))`,
        [jsonChunk]
      )
    );

    // 2. 在途采购（MATERIALIZED + CROSS JOIN 锁定变体为驱动表，走 idx_po_items_variant 点查）
    const transitRows = await this._sumChunks(variantIds, (jsonChunk) =>
      safeQuery(
        `WITH tv AS MATERIALIZED (SELECT value AS vid FROM json_each(?))
         SELECT tv.vid AS vid,
                COALESCE(SUM(MAX(COALESCE(poi.quantity, 0) - COALESCE(poi.received_qty, 0) - COALESCE(poi.cancelled_qty, 0), 0)), 0) AS in_transit_qty
         FROM tv
         CROSS JOIN purchase_order_items poi ON poi.variant_id = tv.vid
         CROSS JOIN purchase_orders po ON po.id = poi.po_id
         WHERE po.status IN ('ordered', 'shipping')
         GROUP BY tv.vid`,
        [jsonChunk]
      )
    );

    // 3. 未满足订单需求（优先 variant_demand_projection，缺失行/缺表时按变体集合回退 order_lines 聚合）
    const demandRows = await this._sumChunks(variantIds, (jsonChunk) =>
      safeQuery(
        `SELECT variant_id AS vid, COALESCE(total_demand, 0) AS total_demand
         FROM variant_demand_projection
         WHERE variant_id IN (SELECT value FROM json_each(?))`,
        [jsonChunk]
      )
    );
    const projectedVariantIds = new Set(demandRows.map((r) => r?.vid).filter(Boolean));
    const missingDemandVariantIds = variantIds.filter((id) => !projectedVariantIds.has(id));
    if (missingDemandVariantIds.length > 0) {
      const fallbackDemandRows = await this._sumChunks(
        missingDemandVariantIds,
        (jsonChunk) =>
          safeQuery(
            `WITH tv AS MATERIALIZED (SELECT value AS vid FROM json_each(?))
             SELECT tv.vid AS vid,
                    COALESCE(SUM(MAX(COALESCE(ol.ordered_qty, 0) - COALESCE(ol.cancelled_qty, 0) - COALESCE(ol.shipped_qty, 0), 0)), 0) AS total_demand
             FROM tv
             CROSS JOIN order_lines ol ON ol.variant_id = tv.vid
             CROSS JOIN orders o ON o.id = ol.order_id
             WHERE o.archived_at IS NULL
               AND o.status IN ('confirmed', 'production', 'shipping', 'arrived')
             GROUP BY tv.vid`,
            [jsonChunk]
          )
      );
      demandRows.push(...fallbackDemandRows);
    }

    // 4. 全站动销（30d 与 60d 单遍条件聚合，锁定 variant_id + occurred_at 索引范围）
    const velocityRows = await this._sumChunks(variantIds, (jsonChunk) =>
      safeQuery(
        `WITH tv AS MATERIALIZED (SELECT value AS vid FROM json_each(?))
         SELECT tv.vid AS vid,
                COALESCE(SUM(CASE WHEN ie.occurred_at >= ? THEN ABS(ie.quantity_delta) ELSE 0 END), 0) AS sold30,
                COALESCE(SUM(ABS(ie.quantity_delta)), 0) AS sold60
         FROM tv
         CROSS JOIN inventory_events ie INDEXED BY idx_inventory_events_variant_occurred_at ON ie.variant_id = tv.vid
         WHERE ie.event_type = 'order_shipment' AND ie.quantity_delta < 0 AND ie.occurred_at >= ?
         GROUP BY tv.vid`,
        [jsonChunk, cutoff30, cutoff60]
      )
    );

    // 5. 可选门店动销（inventory_events.source_id 即出库订单 ID，JOIN orders 校验 store_id）
    const storeVelocityRows = storeId
      ? await this._sumChunks(variantIds, (jsonChunk) =>
          safeQuery(
            `WITH tv AS MATERIALIZED (SELECT value AS vid FROM json_each(?))
             SELECT tv.vid AS vid,
                    COALESCE(SUM(CASE WHEN ie.occurred_at >= ? THEN ABS(ie.quantity_delta) ELSE 0 END), 0) AS sold30,
                    COALESCE(SUM(ABS(ie.quantity_delta)), 0) AS sold60
             FROM tv
             CROSS JOIN inventory_events ie INDEXED BY idx_inventory_events_variant_occurred_at ON ie.variant_id = tv.vid
             CROSS JOIN orders o ON o.id = ie.source_id
             WHERE ie.event_type = 'order_shipment'
               AND ie.quantity_delta < 0
               AND ie.source_type = 'order'
               AND ie.occurred_at >= ?
               AND o.store_id = ?
               AND o.archived_at IS NULL
             GROUP BY tv.vid`,
            [jsonChunk, cutoff30, cutoff60, storeId]
          )
        )
      : [];

    const sumField = (rows, key) =>
      rows.reduce((acc, r) => acc + Math.max(0, Number(r?.[key] || 0)), 0);

    return computeProcurementBaseline({
      onHand: sumField(invRows, 'on_hand'),
      reserved: sumField(invRows, 'reserved'),
      inTransitQty: sumField(transitRows, 'in_transit_qty'),
      totalDemand: sumField(demandRows, 'total_demand'),
      sold30dGlobal: sumField(velocityRows, 'sold30'),
      sold60dGlobal: sumField(velocityRows, 'sold60'),
      sold30dStore: storeId ? sumField(storeVelocityRows, 'sold30') : null,
      sold60dStore: storeId ? sumField(storeVelocityRows, 'sold60') : null,
      hasStoreContext: Boolean(storeId),
      month,
      leadTimeDays,
      targetCoverageDays,
      category: target.category,
      name: target.productName,
      brand: target.brand,
      moq: target.moq,
      orderStep: target.orderStep,
      packSize: target.packSize,
    });
  }

  // ───────────────────────────────────────────────────────────────────────
  // KV 缓存读写（带缓存内容二次溯源复核）
  // ───────────────────────────────────────────────────────────────────────

  _resolveKv(env) {
    if (this.kv !== undefined) return this.kv;
    return env?.AI_KV || env?.KV || null;
  }

  _revalidateCachedIntel(cached, cacheTtlSeconds) {
    if (!cached || typeof cached !== 'object') return null;
    if (cached.intelStatus === 'unavailable' || cached.negative === true) {
      if (cached.intelStatus !== 'unavailable') return null;
      return { ...cached, cacheHit: true };
    }
    if (!['ok', 'degraded'].includes(cached.intelStatus) || !Array.isArray(cached.items)) return null;
    const allowedUrls = Array.isArray(cached.sourceUrls) ? cached.sourceUrls : [];
    const recheck = validateIntelProvenance(cached.items, allowedUrls, {
      sourceNameByUrl: cached.sourceNameByUrl || {},
      sourceLanguageByUrl: cached.sourceLanguageByUrl || {},
      fallbackLanguage: 'en',
    });
    if (recheck.items.length === 0) return null;

    const cachedAt = cached.cachedAt || cached.fetchedAt || null;
    return {
      intelStatus: recheck.droppedCount > 0 ? 'degraded' : cached.intelStatus,
      items: recheck.items,
      reasonCode:
        recheck.droppedCount > 0
          ? 'PROVENANCE_FILTERED'
          : cached.reasonCode !== undefined
            ? cached.reasonCode
            : null,
      provenanceDroppedCount:
        Number(cached.provenanceDroppedCount || 0) + recheck.droppedCount,
      sourceUrls: allowedUrls,
      sourcesChecked: Number(cached.sourcesChecked || 0),
      sourcesSucceeded: Number(cached.sourcesSucceeded || 0),
      sourcesFailed: Number(cached.sourcesFailed || 0),
      cacheTtlSeconds,
      fetchedAt: cached.fetchedAt || cachedAt,
      cachedAt,
      cacheHit: true,
    };
  }

  // ───────────────────────────────────────────────────────────────────────
  // 海外跨语种情报编排（全静默降级）
  // ───────────────────────────────────────────────────────────────────────

  async _computeIntel({ target, env, refresh, signal: optionsSignal = null }) {
    const effectiveEnv = env || {};
    const timestamp = this.now();
    const cacheTtlSeconds = clampInt(
      effectiveEnv.PROCUREMENT_INTEL_CACHE_TTL_SECONDS,
      DEFAULT_INTEL_CACHE_TTL_SECONDS,
      60,
      86400
    );
    const fetchTimeoutMs = clampInt(
      effectiveEnv.PROCUREMENT_INTEL_FETCH_TIMEOUT_MS,
      DEFAULT_INTEL_FETCH_TIMEOUT_MS,
      500,
      10000
    );
    const llmTimeoutMs = clampInt(
      effectiveEnv.PROCUREMENT_INTEL_LLM_TIMEOUT_MS,
      DEFAULT_INTEL_LLM_TIMEOUT_MS,
      1000,
      15000
    );
    const kv = this._resolveKv(effectiveEnv);
    const externalSignal = optionsSignal;

    // 1. 白名单启用源匹配（缺表最小 mock 降级为空列表，不抛错）
    let whitelistSources = [];
    try {
      const rows = await this.sourceRepo.listMatchingForProduct(
        { productId: target.productId, brand: target.brand },
        { limit: 10 }
      );
      whitelistSources = [...(rows || [])]
        .sort(
          (a, b) =>
            // 精确商品源优先（对齐仓储 CASE WHEN product_id IS NOT NULL THEN 0 ELSE 1 END）
            Number(Boolean(b.product_id)) - Number(Boolean(a.product_id)) ||
            Number(a.sort_order || 0) - Number(b.sort_order || 0) ||
            Number(b.created_at || 0) - Number(a.created_at || 0)
        )
        .slice(0, MAX_WHITELIST_SOURCES);
    } catch (error) {
      if (!isMissingTableError(error)) throw error;
      whitelistSources = [];
    }

    // 2. 解析运行时 AI 配置（用于模型版本 cache key 与配置就绪判断，不打印任何密钥）
    const searchProvider =
      this.deps.searchProvider || createProcurementSearchProvider(effectiveEnv, { fetchImpl: this.fetchImpl });
    let resolvedAiEnv = effectiveEnv;
    try {
      const resolveFn =
        this.deps.resolveAiRuntimeEnv ||
        ((db, envArg) => createAIConfigService(db, envArg).resolveRuntimeEnv());
      const r = await resolveFn(this.db, effectiveEnv);
      if (r && typeof r === 'object') resolvedAiEnv = r;
    } catch {
      resolvedAiEnv = effectiveEnv;
    }
    const modelTag = String(resolvedAiEnv.AI_MODELS || resolvedAiEnv.AI_MODEL || 'default-model');

    // 3. 仅基于静态白名单候选源（规范化 URL 排序后）+ 语言 + 搜索 Provider + 模型版本计算缓存键，
    //    避免动态外部搜索结果 URL 抖动打穿缓存
    const searchProviderName =
      typeof searchProvider.getProviderName === 'function'
        ? searchProvider.getProviderName()
        : 'none';
    const whitelistNormUrls = [
      ...new Set(
        whitelistSources.map((s) => normalizeProvenanceUrl(s.url)).filter(Boolean)
      ),
    ].sort();
    const whitelistLanguages = [
      ...new Set(
        whitelistSources.map((s) => (['en', 'ja', 'fr'].includes(s.language) ? s.language : 'en'))
      ),
    ].sort();
    const keyMaterial = JSON.stringify({
      urls: whitelistNormUrls.join('|'),
      languages: whitelistLanguages.join(','),
      searchProvider: searchProviderName,
      modelTag,
    });
    const sourceHash = await sha256Hex(keyMaterial);
    const cacheKey = buildProcurementIntelCacheKey({
      productId: target.productId || 'none',
      variantId: target.variantId || 'all',
      sourceHash,
    });
    const cooldownKey = `${cacheKey}:cooldown`;

    // refresh 30 秒冷却：冷却期内降级走正常缓存读取，避免连点强制刷新击穿外部源站
    let refreshThrottled = false;
    let effectiveRefresh = Boolean(refresh);
    if (effectiveRefresh && kv && typeof kv.get === 'function') {
      try {
        const rawCooldown = await kv.get(cooldownKey);
        const cooldownAtMs = Number(rawCooldown);
        if (
          rawCooldown !== null &&
          rawCooldown !== undefined &&
          rawCooldown !== '' &&
          Number.isFinite(cooldownAtMs) &&
          timestamp >= cooldownAtMs &&
          timestamp - cooldownAtMs < REFRESH_COOLDOWN_MS
        ) {
          refreshThrottled = true;
          effectiveRefresh = false;
        }
      } catch {
        // KV 不可用时不阻断刷新
      }
    }

    const shouldWriteCooldown = Boolean(refresh) && !refreshThrottled;
    let cooldownRecorded = false;
    const persistResult = async (result, extraMeta = {}) => {
      const finalResult = refreshThrottled ? { ...result, refreshThrottled: true } : result;
      // 客户端已断开：绝不写负缓存或冷却标记，也不覆盖已有缓存
      if (externalSignal?.aborted) return finalResult;
      if (kv && typeof kv.put === 'function') {
        const isNegative = result.intelStatus === 'unavailable';
        let shouldWriteCacheRecord = true;

        // refresh 强制刷新失败产生负缓存时：若已有有效正缓存则保留不覆盖，仍写冷却标记防连点
        if (isNegative && Boolean(refresh) && typeof kv.get === 'function') {
          try {
            const rawExisting = await kv.get(cacheKey);
            if (rawExisting) {
              const parsedExisting = JSON.parse(rawExisting);
              const existingPositive = this._revalidateCachedIntel(
                parsedExisting,
                cacheTtlSeconds
              );
              if (
                existingPositive &&
                (existingPositive.intelStatus === 'ok' ||
                  existingPositive.intelStatus === 'degraded')
              ) {
                shouldWriteCacheRecord = false;
              }
            }
          } catch {
            // 读取旧缓存失败不阻断负缓存逻辑
          }
        }

        if (shouldWriteCacheRecord && !externalSignal?.aborted) {
          const record = {
            ...result,
            ...extraMeta,
            ...(isNegative
              ? { negative: true, cacheTtlSeconds: NEGATIVE_INTEL_CACHE_TTL_SECONDS }
              : {}),
            cachedAt: timestamp,
          };
          try {
            await kv.put(cacheKey, JSON.stringify(record), {
              expirationTtl: isNegative
                ? NEGATIVE_INTEL_CACHE_TTL_SECONDS
                : cacheTtlSeconds,
            });
          } catch {
            // KV 写失败不影响返回结果
          }
        }
        if (
          shouldWriteCooldown &&
          !cooldownRecorded &&
          !externalSignal?.aborted
        ) {
          cooldownRecorded = true;
          try {
            await kv.put(cooldownKey, String(timestamp), { expirationTtl: 60 });
          } catch {
            // 冷却标记写失败静默降级
          }
        }
      }
      return finalResult;
    };

    if (!effectiveRefresh && kv && typeof kv.get === 'function') {
      try {
        const rawCached = await kv.get(cacheKey);
        if (rawCached) {
          const parsedCached = JSON.parse(rawCached);
          const revalidated = this._revalidateCachedIntel(parsedCached, cacheTtlSeconds);
          if (revalidated) {
            return refreshThrottled ? { ...revalidated, refreshThrottled: true } : revalidated;
          }
        }
      } catch {
        // KV 读取失败或内容损坏静默回退实时计算
      }
    }

    // 4. 构造候选抓取列表（白名单 + 可插拔搜索补充，按规范化 URL 去重）
    const candidates = [];
    const seenNormUrls = new Set();
    const pushCandidate = (item) => {
      if (candidates.length >= MAX_FETCH_URLS_PER_REQUEST) return;
      try {
        assertSafeExternalUrl(item.url, { allowHttp: false });
      } catch {
        return;
      }
      const norm = normalizeProvenanceUrl(item.url);
      if (!norm || seenNormUrls.has(norm)) return;
      seenNormUrls.add(norm);
      candidates.push(item);
    };

    for (const s of whitelistSources) {
      pushCandidate({
        url: s.url,
        language: ['en', 'ja', 'fr'].includes(s.language) ? s.language : 'en',
        sourceName: s.name || s.url,
        origin: 'whitelist',
      });
    }

    let searchDegraded = false;
    // 白名单候选已推满抓取上限时跳过外部搜索，避免无意义外部调用与失败降级标记
    if (
      candidates.length < MAX_FETCH_URLS_PER_REQUEST &&
      typeof searchProvider.isConfigured === 'function' &&
      searchProvider.isConfigured()
    ) {
      try {
        const queryText = `${target.brand || ''} ${target.productName || ''} new arrivals sale`.trim();
        const searchRes = await searchProvider.search({
          query: queryText || 'new arrivals',
          language: 'en',
          limit: 3,
          signal: externalSignal || undefined,
        });
        if (!searchRes || searchRes.ok !== true) {
          searchDegraded = true;
        } else {
          const searchUrls = (searchRes.urls || []).slice(0, MAX_SEARCH_SUPPLEMENT_URLS);
          for (const u of searchUrls) {
            pushCandidate({
              url: u,
              language: 'en',
              sourceName: `${typeof searchProvider.getProviderName === 'function' ? searchProvider.getProviderName() : 'search'} search`,
              origin: 'search',
            });
          }
        }
      } catch {
        searchDegraded = true;
      }
    }

    if (candidates.length === 0) {
      return persistResult(
        buildUnavailableIntel({
          reasonCode: 'NO_ENABLED_SOURCES',
          cacheTtlSeconds,
          timestamp,
        })
      );
    }

    // 5. 并发安全抓取（单源失败互不影响，全部失败才降级）
    const fetchResults = await Promise.all(
      candidates.map((c) =>
        fetchIntelSourcePage({
          url: c.url,
          language: c.language,
          timeoutMs: fetchTimeoutMs,
          fetchImpl: this.fetchImpl,
          externalSignal,
        }).catch(() => ({ ok: false, url: c.url, reasonCode: 'FETCH_FAILED' }))
      )
    );

    const fetchedPages = [];
    const failedPages = [];
    fetchResults.forEach((result, idx) => {
      if (result && result.ok && result.text) {
        fetchedPages.push({
          url: result.url,
          text: result.text,
          language: candidates[idx].language,
          sourceName: candidates[idx].sourceName,
        });
      } else {
        failedPages.push(result?.reasonCode || 'FETCH_FAILED');
      }
    });

    const sourcesChecked = candidates.length;
    const sourcesSucceeded = fetchedPages.length;
    const sourcesFailed = failedPages.length;

    if (fetchedPages.length === 0) {
      return persistResult(
        buildUnavailableIntel({
          reasonCode: 'ALL_SOURCES_UNREACHABLE',
          cacheTtlSeconds,
          timestamp,
          sourcesChecked,
          sourcesSucceeded,
          sourcesFailed,
        })
      );
    }

    const fetchedUrlStrings = fetchedPages.map((p) => p.url);

    // 6. AI 配置就绪检查（不泄露密钥内容）
    const hasAiConfig = Boolean(
      resolvedAiEnv.AI_API_KEY &&
        resolvedAiEnv.AI_API_URL &&
        (resolvedAiEnv.AI_MODELS || resolvedAiEnv.AI_MODEL)
    );
    if (!hasAiConfig) {
      return persistResult(
        buildUnavailableIntel({
          reasonCode: 'AI_NOT_CONFIGURED',
          cacheTtlSeconds,
          timestamp,
          sourcesChecked,
          sourcesSucceeded,
          sourcesFailed,
          sourceUrls: fetchedUrlStrings,
        })
      );
    }

    // 7. LLM 跨语种提炼（自建 AbortController 硬超时，超时立即中止网关退避与在途请求）
    const llmEnv = {
      ...resolvedAiEnv,
      AI_REQUEST_TIMEOUT_MS: String(llmTimeoutMs),
      AI_RETRY_MAX_RETRIES: '0',
    };
    const controller = new AbortController();
    const onExternalAbort = () => {
      try {
        controller.abort('client-disconnected');
      } catch {
        controller.abort();
      }
    };
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => {
      try {
        controller.abort('procurement-intel-timeout');
      } catch {
        controller.abort();
      }
    }, llmTimeoutMs);

    let aiResponse;
    try {
      const messages = buildIntelExtractionMessages({ target, pages: fetchedPages });
      aiResponse = await this.aiCaller(messages, llmEnv, controller.signal);
    } catch (err) {
      const externallyAborted = Boolean(externalSignal?.aborted);
      const isTimeout =
        !externallyAborted &&
        (controller.signal.aborted ||
          err?.name === 'AbortError' ||
          err?.name === 'TimeoutError' ||
          err?.code === 'AI_REQUEST_ABORTED' ||
          /aborted|timeout/i.test(String(err?.message || '')));
      const reasonCode = externallyAborted
        ? 'LLM_REQUEST_FAILED'
        : isTimeout
          ? 'LLM_TIMEOUT'
          : err?.code === 'AI_CONFIG_MISSING'
            ? 'AI_NOT_CONFIGURED'
            : 'LLM_REQUEST_FAILED';
      console.warn('[ProcurementAdvice] LLM 情报提炼降级:', reasonCode);
      return persistResult(
        buildUnavailableIntel({
          reasonCode,
          cacheTtlSeconds,
          timestamp,
          sourcesChecked,
          sourcesSucceeded,
          sourcesFailed,
          sourceUrls: fetchedUrlStrings,
        })
      );
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    }

    const content =
      aiResponse?.choices?.[0]?.message?.content ??
      aiResponse?.content ??
      '';
    const extracted = extractJsonItemsFromText(content);
    if (!extracted.ok) {
      return persistResult(
        buildUnavailableIntel({
          reasonCode: 'LLM_PARSE_FAILED',
          cacheTtlSeconds,
          timestamp,
          sourcesChecked,
          sourcesSucceeded,
          sourcesFailed,
          sourceUrls: fetchedUrlStrings,
        })
      );
    }

    // 8. 代码级原文溯源硬校验（sourceUrl 必须属于本次真实抓取成功 URL 集合）
    const sourceNameByUrl = {};
    const sourceLanguageByUrl = {};
    for (const p of fetchedPages) {
      sourceNameByUrl[p.url] = p.sourceName;
      sourceLanguageByUrl[p.url] = p.language;
    }

    const validated = validateIntelProvenance(extracted.items, fetchedUrlStrings, {
      sourceNameByUrl,
      sourceLanguageByUrl,
      fallbackLanguage: fetchedPages[0].language || 'en',
      pageTextByUrl: new Map(
        fetchedPages.map((p) => [normalizeProvenanceUrl(p.url), p.text])
      ),
    });

    if (validated.items.length === 0) {
      const reasonCode =
        validated.droppedCount > 0 ? 'NO_VERIFIED_SOURCES' : 'NO_SIGNAL_EXTRACTED';
      return persistResult(
        buildUnavailableIntel({
          reasonCode,
          cacheTtlSeconds,
          timestamp,
          sourcesChecked,
          sourcesSucceeded,
          sourcesFailed,
          sourceUrls: fetchedUrlStrings,
          provenanceDroppedCount: validated.droppedCount,
        })
      );
    }

    const isDegraded =
      sourcesFailed > 0 || validated.droppedCount > 0 || searchDegraded;
    const reasonCode =
      validated.droppedCount > 0
        ? 'PROVENANCE_FILTERED'
        : sourcesFailed > 0
          ? 'PARTIAL_SOURCE_FETCH_FAILED'
          : searchDegraded
            ? 'SEARCH_UNAVAILABLE'
            : null;

    const result = {
      intelStatus: isDegraded ? 'degraded' : 'ok',
      items: validated.items,
      reasonCode,
      provenanceDroppedCount: validated.droppedCount,
      sourceUrls: fetchedUrlStrings,
      sourcesChecked,
      sourcesSucceeded,
      sourcesFailed,
      cacheHit: false,
      cacheTtlSeconds,
      fetchedAt: timestamp,
    };

    // 9. 有效结果正常缓存并做二次溯源复核；unavailable 短 TTL 负缓存由 persistResult 统一处理
    return persistResult(result, { sourceNameByUrl, sourceLanguageByUrl });
  }

  /**
   * 获取动态采购意见卡完整数据（基线 + 情报）。
   * 海外情报任何未预期异常均在情报层最外层捕获降级，绝不抛 5xx 阻塞采购审批。
   */
  async getAdvice({
    productId = null,
    variantId = null,
    storeId = null,
    refresh = false,
    env = null,
    signal = null,
  } = {}) {
    if (!variantId && !productId) {
      throw new BadRequestError('productId 或 variantId 至少提供一个');
    }

    const target = await this._resolveTarget({ productId, variantId });
    const baseline = await this._collectBaselineData(target, storeId);

    let intel;
    try {
      intel = await this._computeIntel({
        target,
        env: env || this.deps.env || {},
        refresh: Boolean(refresh),
        signal,
      });
    } catch (error) {
      const rawTag = String(error?.code || error?.name || '');
      const safeTag = /^[A-Za-z0-9_]{1,64}$/.test(rawTag) ? rawTag : 'INTEL_ERROR';
      console.warn('[ProcurementAdvice] 情报模块静默降级为仅基线:', safeTag);
      intel = buildUnavailableIntel({
        reasonCode: 'INTEL_INTERNAL_DEGRADED',
        cacheTtlSeconds: DEFAULT_INTEL_CACHE_TTL_SECONDS,
        timestamp: this.now(),
      });
    }

    return {
      target: {
        productId: target.productId,
        variantId: target.variantId,
        isProductAggregate: target.isProductAggregate,
        productName: target.productName,
        sku: target.sku,
        brand: target.brand,
        series: target.series,
        category: target.category,
        storeId: storeId || null,
      },
      baseline,
      intel,
    };
  }
}
