/**
 * 销售端以图搜图统一配置解析与零超额安全钳制。
 *
 * 所有安全红线在此强制收口：
 * - Workers AI 免费线为 10,000 Neurons/UTC日；系统默认硬上限 7,500（绝对最高钳制 9,000）
 * - 默认开启线上优先池（70%）与后台刷库让道池（30%）双池隔离
 * - 默认 VISUAL_SEARCH_ENABLED = false，待完成额度标定与首版快照后再显式开启
 */

export const DEFAULT_VISUAL_EMBEDDING_PROVIDER = 'workers-ai';
export const DEFAULT_VISUAL_EMBEDDING_MODEL = '@cf/google/embeddinggemma-2';
export const DEFAULT_VISUAL_EMBEDDING_DIM = 512;
export const DEFAULT_NEURONS_PER_CALL = 25;
export const DEFAULT_DAILY_NEURON_CAP = 7500;
export const ABSOLUTE_MAX_FREE_DAILY_NEURON_CAP = 9000;
export const DEFAULT_DAILY_MAX_CALLS = 300;
export const DEFAULT_ONLINE_SHARE = 0.7;
export const DEFAULT_MAX_IMAGE_BYTES = 1_572_864; // 1.5 MiB
export const DEFAULT_VECTOR_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const VISUAL_SNAPSHOT_R2_PREFIX = 'internal/visual-index/v1/';

function parseBooleanFlag(raw, fallback = false) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

function parsePositiveInt(raw, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function parseShareRatio(raw, fallback = DEFAULT_ONLINE_SHARE) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0 || num >= 1) return fallback;
  return Math.max(0.1, Math.min(0.95, num));
}

/**
 * 解析并钳制以图搜图运行配置
 *
 * @param {Record<string, any>} env
 */
export function resolveVisualSearchConfig(env = {}) {
  const enabled = parseBooleanFlag(env?.VISUAL_SEARCH_ENABLED, false);
  const provider = String(env?.VISUAL_EMBEDDING_PROVIDER || DEFAULT_VISUAL_EMBEDDING_PROVIDER)
    .trim()
    .toLowerCase();
  const modelId = String(env?.VISUAL_EMBEDDING_MODEL || DEFAULT_VISUAL_EMBEDDING_MODEL).trim();
  const dimensions = parsePositiveInt(env?.VISUAL_EMBEDDING_DIM, DEFAULT_VISUAL_EMBEDDING_DIM, {
    min: 64,
    max: 1536,
  });

  // 强制防超额硬钳制：除非显式放开一次性初始刷库（且仍只用于离线任务），绝不超过 9,000 Neurons/日
  const neuronsPerCall = parsePositiveInt(
    env?.VISUAL_SEARCH_NEURONS_PER_CALL,
    DEFAULT_NEURONS_PER_CALL,
    { min: 1, max: 500 }
  );
  const dailyNeuronCap = parsePositiveInt(
    env?.VISUAL_SEARCH_DAILY_NEURON_CAP,
    DEFAULT_DAILY_NEURON_CAP,
    { min: 100, max: ABSOLUTE_MAX_FREE_DAILY_NEURON_CAP }
  );
  const dailyMaxCalls = parsePositiveInt(
    env?.VISUAL_SEARCH_DAILY_MAX_CALLS,
    DEFAULT_DAILY_MAX_CALLS,
    { min: 10, max: 2000 }
  );
  const onlineShare = parseShareRatio(env?.VISUAL_SEARCH_ONLINE_SHARE, DEFAULT_ONLINE_SHARE);

  const onlineNeuronCap = Math.max(neuronsPerCall, Math.floor(dailyNeuronCap * onlineShare));
  const backfillNeuronCap = Math.max(neuronsPerCall, dailyNeuronCap - onlineNeuronCap);
  const onlineMaxCalls = Math.max(1, Math.floor(dailyMaxCalls * onlineShare));
  const backfillMaxCalls = Math.max(1, dailyMaxCalls - onlineMaxCalls);

  const maxImageBytes = parsePositiveInt(
    env?.VISUAL_SEARCH_MAX_IMAGE_BYTES,
    DEFAULT_MAX_IMAGE_BYTES,
    { min: 65_536, max: 4_194_304 }
  );

  return {
    enabled,
    provider,
    modelId,
    dimensions,
    neuronsPerCall,
    dailyNeuronCap,
    dailyMaxCalls,
    onlineShare,
    onlineNeuronCap,
    backfillNeuronCap,
    onlineMaxCalls,
    backfillMaxCalls,
    maxImageBytes,
    vectorCacheTtlSeconds: DEFAULT_VECTOR_CACHE_TTL_SECONDS,
    snapshotPrefix: VISUAL_SNAPSHOT_R2_PREFIX,
  };
}

/**
 * 计算 UTC 自然日配额键与距离次日 UTC 00:00 的秒数
 *
 * @param {number} [nowMs]
 */
export function getUtcQuotaWindow(nowMs = Date.now()) {
  const now = new Date(nowMs);
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const nextMidnightMs = Date.UTC(yyyy, now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0);
  const retryAfterSeconds = Math.max(60, Math.ceil((nextMidnightMs - nowMs) / 1000));
  return {
    quotaKey: `day:${yyyy}-${mm}-${dd}`,
    utcDate: `${yyyy}-${mm}-${dd}`,
    retryAfterSeconds,
  };
}
