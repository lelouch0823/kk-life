import { parseBooleanFlag, parseModelList } from './config-schema.js';
import { aiLogger } from './logger.js';

const MODEL_COOLDOWNS = new Map();
const MODEL_HEALTH = new Map();

const COOLDOWN_DURATION = 60 * 1000;
const DEFAULT_HEALTH_WINDOW = 20;
const MIN_HEALTH_WINDOW = 5;
const MAX_HEALTH_WINDOW = 200;
const MAX_MODELS_IN_HEALTH_MAP = 100; // 健康状态 Map 最大模型数，防止无界增长
const MAX_MODELS_IN_COOLDOWN_MAP = 100; // 冷却 Map 最大模型数，防止无界增长

function pruneExpiredCooldowns(now = Date.now()) {
  for (const [model, expiry] of MODEL_COOLDOWNS.entries()) {
    if (now > expiry) {
      MODEL_COOLDOWNS.delete(model);
    }
  }
}

export { parseBooleanFlag };

export function parseHealthWindow(value) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return DEFAULT_HEALTH_WINDOW;
  return Math.min(MAX_HEALTH_WINDOW, Math.max(MIN_HEALTH_WINDOW, n));
}

function ensureModelHealth(modelName) {
  if (!MODEL_HEALTH.has(modelName)) {
    // 超过上限时淘汰最早的条目（LRU 策略）
    if (MODEL_HEALTH.size >= MAX_MODELS_IN_HEALTH_MAP) {
      const firstKey = MODEL_HEALTH.keys().next().value;
      if (firstKey) {
        MODEL_HEALTH.delete(firstKey);
      }
    }
    MODEL_HEALTH.set(modelName, { events: [] });
  }
  return MODEL_HEALTH.get(modelName);
}

export function recordModelHealth(
  modelName,
  { ok, latencyMs = null },
  windowSize = DEFAULT_HEALTH_WINDOW
) {
  const store = ensureModelHealth(modelName);
  store.events.push({
    ok: Boolean(ok),
    latencyMs: Number.isFinite(latencyMs) ? latencyMs : null,
    at: Date.now(),
  });

  if (store.events.length > windowSize) {
    store.events.splice(0, store.events.length - windowSize);
  }
}

function getModelMetrics(modelName) {
  const store = MODEL_HEALTH.get(modelName);
  const events = Array.isArray(store?.events) ? store.events : [];
  const requests = events.length;
  const failures = events.filter((item) => !item.ok).length;
  const successfulEvents = events.filter((item) => item.ok && Number.isFinite(item.latencyMs));
  const avgLatencyMs =
    successfulEvents.length > 0
      ? Math.round(
          successfulEvents.reduce((acc, item) => acc + item.latencyMs, 0) / successfulEvents.length
        )
      : null;
  const failureRate = requests > 0 ? failures / requests : 0;
  const lastSuccessAt = [...events].reverse().find((item) => item.ok)?.at || null;
  const lastFailureAt = [...events].reverse().find((item) => !item.ok)?.at || null;
  const latencyScore = Number.isFinite(avgLatencyMs) ? avgLatencyMs : 1000;
  const score = failureRate * 100000 + latencyScore;

  return { requests, failures, failureRate, avgLatencyMs, lastSuccessAt, lastFailureAt, score };
}

function rankFallbackModels(models) {
  if (!Array.isArray(models) || models.length <= 2) return models;
  const primary = models[0];
  const fallbackSorted = [...models.slice(1)].sort((left, right) => {
    const leftMetrics = getModelMetrics(left);
    const rightMetrics = getModelMetrics(right);
    if (leftMetrics.score !== rightMetrics.score) {
      return leftMetrics.score - rightMetrics.score;
    }
    return left.localeCompare(right);
  });
  return [primary, ...fallbackSorted];
}

export function parseModels(modelsEnv) {
  return parseModelList(modelsEnv);
}

export function resolveModelOrder(models, env) {
  const enabled = parseBooleanFlag(env?.AI_DYNAMIC_FALLBACK_ENABLED, false);
  if (!enabled) return [...models];
  return rankFallbackModels(models);
}

export function isModelAvailable(modelName) {
  if (!MODEL_COOLDOWNS.has(modelName)) return true;
  const expiry = MODEL_COOLDOWNS.get(modelName);
  if (Date.now() > expiry) {
    MODEL_COOLDOWNS.delete(modelName);
    return true;
  }
  return false;
}

export function markModelRateLimited(modelName) {
  if (!modelName) return;
  const now = Date.now();
  pruneExpiredCooldowns(now);
  if (!MODEL_COOLDOWNS.has(modelName) && MODEL_COOLDOWNS.size >= MAX_MODELS_IN_COOLDOWN_MAP) {
    const oldestKey = MODEL_COOLDOWNS.keys().next().value;
    if (oldestKey) {
      MODEL_COOLDOWNS.delete(oldestKey);
    }
  }
  aiLogger.warn('[AI][ModelCooldown]', {
    model: modelName,
    cooldownSeconds: COOLDOWN_DURATION / 1000,
  });
  MODEL_COOLDOWNS.set(modelName, now + COOLDOWN_DURATION);
}

export function getNextAvailableModelIndex(models, currentIndex) {
  for (let i = currentIndex + 1; i < models.length; i += 1) {
    if (isModelAvailable(models[i])) {
      return i;
    }
  }
  return -1;
}

export function getModelHealthSnapshot({ models = [], windowSize = DEFAULT_HEALTH_WINDOW } = {}) {
  const normalizedWindow = parseHealthWindow(windowSize);
  const knownModels = [
    ...new Set([
      ...models.filter(Boolean).map((item) => String(item).trim()),
      ...Array.from(MODEL_HEALTH.keys()),
    ]),
  ];

  return {
    windowSize: normalizedWindow,
    models: knownModels.map((model) => ({
      model,
      ...getModelMetrics(model),
    })),
  };
}

export function resetModelHealthStatsForTests() {
  MODEL_COOLDOWNS.clear();
  MODEL_HEALTH.clear();
}

const VISION_MODEL_PATTERNS = Object.freeze([
  /\bvision\b/i,
  /\bmultimodal\b/i,
  /\b4o\b/i,
  /\bomni\b/i,
  /\bgemini\b/i,
  /\bclaude[-_. ]?3(?:[-_. ]?\d+)?\b/i,
  /\bclaude[-_. ]?(?:sonnet|opus|haiku)[-_. ]?4\b/i,
  /\bqwen\d*(?:\.\d+)?[-_. ]?vl\b/i,
  /\bglm[-_. ]?4v\b/i,
  /\binternvl\b/i,
  /\bminicpm[-_. ]?v\b/i,
  /\bllava\b/i,
  /\bpixtral\b/i,
  /\bgpt[-_. ]?4(?:\.\d+)?[-_. ]?o\b/i,
  /\bgpt[-_. ]?4\.1\b/i,
  /\bgpt[-_. ]?5(?:\.\d+)?/i,
]);

/**
 * 明确支持「多模态图像输入 + Function Calling 工具调用」协同的模型模式：
 * 采取保守白名单策略；未命中的模型在发图场景回退到纯视觉描述（tools=[]），确保稳定性。
 */
const VISION_WITH_TOOLS_MODEL_PATTERNS = Object.freeze([
  /\bgpt[-_. ]?4o\b/i,
  /\bgpt[-_. ]?4\.1\b/i,
  /\bgpt[-_. ]?5(?:\.\d+)?(?:[-_. ]?(?:pro|mini|nano))?\b/i,
  /\bclaude[-_. ]?3(?:[-_. ]?\d+)?\b/i,
  /\bclaude[-_. ]?(?:sonnet|opus|haiku)[-_. ]?4\b/i,
  /\bgemini[-_. ]?(?:1\.5|2(?:\.\d+)?|3(?:\.\d+)?)/i,
  /\bqwen\d*(?:\.\d+)?[-_. ]?vl[-_. ]?(?:max|plus|turbo)/i,
]);

export function inferModelSupportsVision(modelName = '') {
  const normalized = String(modelName || '').trim();
  if (!normalized) return false;
  return VISION_MODEL_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function inferModelSupportsVisionTools(modelName = '') {
  const normalized = String(modelName || '').trim();
  if (!normalized) return false;
  return VISION_WITH_TOOLS_MODEL_PATTERNS.some((pattern) => pattern.test(normalized));
}
