/**
 * 海外买手店动态采购意见卡 — 情报结构化校验与代码级原文溯源防幻觉纯模块
 *
 * 纯净无 IO：仅做纯数据归一、白名单溯源比对与字段清洗。
 * 核心红线：
 * - 每条 LLM 结论的 `sourceUrl` 规范化后必须精确属于本次真实抓取成功（或缓存校验通过）的 URL 集合；
 * - `sourceName` 与 `language` 绝不采用 LLM 自述，强制由代码根据已抓取来源映射填充，杜绝伪造来源署名；
 * - 全部字段白名单化与长度截断，拒绝原型链键污染。
 */

export const INTEL_SIGNAL_TYPES = Object.freeze([
  'new_arrival',
  'promotion',
  'stockout',
  'price_anchor',
  'trend',
  'other',
]);

export const INTEL_LANGUAGES = Object.freeze(['en', 'ja', 'fr']);
export const INTEL_STATUSES = Object.freeze(['ok', 'degraded', 'unavailable']);
export const INTEL_MAX_ITEMS = 12;

/**
 * 规范化 URL 用于溯源精确比对（纯字符串算法、零运行时全局依赖，满足 shared WinterCG 纯净规则）。
 * 统一协议与主机大小写、去默认端口、去 hash、补根路径 `/`；拒绝非 http/https、userinfo 与含空白的主机名。
 */
export function normalizeProvenanceUrl(url) {
  const raw = String(url || '').trim();
  if (!raw || /\s/.test(raw)) return null;
  const withoutHash = raw.split('#')[0];
  const match = withoutHash.match(/^(https?):\/\/([^/?#]+)([\s\S]*)$/i);
  if (!match) return null;

  const scheme = match[1].toLowerCase();
  let authority = match[2].toLowerCase();
  const rest = match[3] || '';
  if (!authority || authority.includes('@')) return null;

  if (scheme === 'https' && authority.endsWith(':443')) {
    authority = authority.slice(0, -4);
  } else if (scheme === 'http' && authority.endsWith(':80')) {
    authority = authority.slice(0, -3);
  }
  if (!authority) return null;

  let pathAndQuery = rest;
  if (!pathAndQuery) pathAndQuery = '/';
  else if (pathAndQuery.startsWith('?')) pathAndQuery = `/${pathAndQuery}`;

  return `${scheme}://${authority}${pathAndQuery}`;
}

/**
 * 构建允许溯源的 URL 集合（规范化后）。
 */
export function buildAllowedSourceUrlSet(sourceUrls = []) {
  const set = new Set();
  for (const u of Array.isArray(sourceUrls) ? sourceUrls : []) {
    const norm = normalizeProvenanceUrl(u);
    if (norm) set.add(norm);
  }
  return set;
}

function toSafeLookupMap(objOrMap) {
  if (objOrMap instanceof Map) return objOrMap;
  const map = new Map();
  if (!objOrMap || typeof objOrMap !== 'object') return map;
  for (const [k, v] of Object.entries(objOrMap)) {
    if (v !== undefined && v !== null) map.set(String(k), String(v));
  }
  return map;
}

function lookupByUrl(map, normalizedUrl, rawCanonicalUrl) {
  if (map.has(normalizedUrl)) return map.get(normalizedUrl);
  if (map.has(rawCanonicalUrl)) return map.get(rawCanonicalUrl);
  return undefined;
}

function cleanOptionalText(value, maxLength) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

/**
 * 对 LLM 提炼输出执行代码级溯源硬校验与字段白名单清洗。
 *
 * @param {*} rawItems - LLM JSON 解析出的原始条目（期望数组）
 * @param {Set<string>|string[]} allowedUrls - 本次真实抓取成功的 URL 列表或规范化 Set
 * @param {{ sourceNameByUrl?: Object|Map, sourceLanguageByUrl?: Object|Map, fallbackLanguage?: string }} [options]
 */
export function validateIntelProvenance(
  rawItems,
  allowedUrls,
  { sourceNameByUrl = {}, sourceLanguageByUrl = {}, fallbackLanguage = 'en' } = {}
) {
  if (!Array.isArray(rawItems)) {
    return {
      items: [],
      droppedCount: 1,
      droppedReasons: { INVALID_LLM_PAYLOAD: 1 },
      invalidPayload: true,
    };
  }

  const rawUrlList = allowedUrls instanceof Set ? [...allowedUrls] : allowedUrls || [];
  const allowedNormSet =
    allowedUrls instanceof Set ? allowedUrls : buildAllowedSourceUrlSet(rawUrlList);

  // 建立「规范化 URL -> 原始真实抓取 URL 字符串」映射，保证输出 sourceUrl 精确来自真实来源
  const canonicalByNorm = new Map();
  for (const raw of rawUrlList) {
    const norm = normalizeProvenanceUrl(raw);
    if (norm && !canonicalByNorm.has(norm)) {
      canonicalByNorm.set(norm, String(raw).trim());
    }
  }

  // 兼容以规范化 URL 或原始 URL 作为键传入的来源名称/语言映射表
  const rawNameMap = toSafeLookupMap(sourceNameByUrl);
  const rawLangMap = toSafeLookupMap(sourceLanguageByUrl);
  const nameByNorm = new Map();
  const langByNorm = new Map();
  for (const [key, val] of rawNameMap.entries()) {
    const norm = normalizeProvenanceUrl(key);
    if (norm) nameByNorm.set(norm, val);
  }
  for (const [key, val] of rawLangMap.entries()) {
    const norm = normalizeProvenanceUrl(key);
    if (norm) langByNorm.set(norm, val);
  }

  const safeFallbackLang = INTEL_LANGUAGES.includes(fallbackLanguage) ? fallbackLanguage : 'en';
  const droppedReasons = {};
  const recordDrop = (reasonCode) => {
    droppedReasons[reasonCode] = (droppedReasons[reasonCode] || 0) + 1;
  };

  const items = [];
  let droppedCount = 0;

  for (let idx = 0; idx < rawItems.length; idx += 1) {
    const entry = rawItems[idx];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      droppedCount += 1;
      recordDrop('INVALID_ITEM_SHAPE');
      continue;
    }

    const rawSourceUrl = typeof entry.sourceUrl === 'string' ? entry.sourceUrl.trim() : '';
    if (!rawSourceUrl) {
      droppedCount += 1;
      recordDrop('MISSING_SOURCE_URL');
      continue;
    }
    const normUrl = normalizeProvenanceUrl(rawSourceUrl);
    if (!normUrl) {
      droppedCount += 1;
      recordDrop('INVALID_SOURCE_URL');
      continue;
    }
    if (!allowedNormSet.has(normUrl)) {
      droppedCount += 1;
      recordDrop('UNVERIFIED_SOURCE_URL');
      continue;
    }

    const title = cleanOptionalText(entry.title, 120);
    if (!title) {
      droppedCount += 1;
      recordDrop('MISSING_TITLE');
      continue;
    }
    const summary = cleanOptionalText(entry.summary, 400);
    if (!summary) {
      droppedCount += 1;
      recordDrop('MISSING_SUMMARY');
      continue;
    }

    const canonicalUrl = canonicalByNorm.get(normUrl) || normUrl;
    const mappedSourceName =
      nameByNorm.get(normUrl) ??
      lookupByUrl(rawNameMap, normUrl, rawSourceUrl) ??
      canonicalUrl;
    const mappedLanguage =
      langByNorm.get(normUrl) ?? lookupByUrl(rawLangMap, normUrl, rawSourceUrl);
    const resolvedLanguage = INTEL_LANGUAGES.includes(mappedLanguage)
      ? mappedLanguage
      : safeFallbackLang;

    items.push({
      title,
      summary,
      signalType: INTEL_SIGNAL_TYPES.includes(entry.signalType) ? entry.signalType : 'other',
      priceText: cleanOptionalText(entry.priceText, 80),
      discountText: cleanOptionalText(entry.discountText, 80),
      originalQuote: cleanOptionalText(entry.originalQuote, 200),
      sourceUrl: canonicalUrl,
      sourceName: String(mappedSourceName || canonicalUrl).slice(0, 120),
      language: resolvedLanguage,
    });

    if (items.length >= INTEL_MAX_ITEMS) {
      const remainingCount = rawItems.length - (idx + 1);
      if (remainingCount > 0) {
        droppedCount += remainingCount;
        droppedReasons.OVER_ITEM_LIMIT = (droppedReasons.OVER_ITEM_LIMIT || 0) + remainingCount;
      }
      break;
    }
  }

  return {
    items,
    droppedCount,
    droppedReasons,
    invalidPayload: false,
  };
}

/**
 * 生成 KV 缓存键（前缀固定 + product/variant + 候选源与模型版本哈希）。
 */
export function buildProcurementIntelCacheKey({ productId, variantId = null, sourceHash = '' } = {}) {
  const p = encodeURIComponent(String(productId || 'none'));
  const v = encodeURIComponent(String(variantId || 'all'));
  const h = String(sourceHash || 'default');
  return `procure:advice:intel:v1:${p}:${v}:${h}`;
}
