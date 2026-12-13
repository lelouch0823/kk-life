/**
 * AI Request Executor (Iterative Frozen ModelExecutionPlan)
 *
 * SOTA 运行时特性：
 * - 单次请求冻结候选模型排序（resolveModelOrder 仅计算一次），杜绝递归动态重排导致的索引漂移；
 * - 统一重试与降级策略：408/425/5xx/网络超时按退避重试，重试耗尽自动切下一健康备模；429 优先立即切备模；
 * - 200 成功响应遇到低剩余配额头时仅标记冷却供下次请求避让，绝不丢弃已生成的 200 响应；
 * - 严格取消所有丢弃响应的 `response.body`，并在 `sleep` 正常结束时移除 `AbortSignal` 监听；
 * - 零向 `functions/utils/*` 的反向依赖（`getRateLimitStatus` 内聚于本模块）。
 */

import {
  getNextAvailableModelIndex,
  isModelAvailable,
  markModelRateLimited,
  parseHealthWindow,
  parseModels,
  recordModelHealth,
  resolveModelOrder,
} from './model-policy.js';
import { parseBooleanFlag, parseNumberValue } from './config-schema.js';
import { MSG } from '../api/utils/messages.js';
import { RETRYABLE_HTTP_STATUSES, classifyAIError } from './retry-manager.js';
import { createStructuredAbortError } from './request-context.js';
import { assertSafeExternalUrl } from '../lib/hono/_shared/url-security.js';
import { cancelResponseBodySafely } from '../lib/net/safe-fetch.js';
import { aiLogger } from './logger.js';

/** 默认限流上限值（当响应头缺失时使用） */
const DEFAULT_RATE_LIMIT = 9999;

const SAME_MODEL_RETRYABLE_STATUSES = new Set([408, 425, 500, 502, 503, 504]);

/**
 * 从上游响应头中提取限流状态（统一出口，消除与 utils/ai-utils.js 的循环依赖）
 * @param {Response} response - fetch 响应对象
 * @returns {{ remaining: number, limit: number, modelRemaining: number, modelLimit: number }}
 */
export function getRateLimitStatus(response) {
  const getHeader = (name) => response?.headers?.get?.(name);
  const parseLimitHeader = (name) => {
    const raw = getHeader(name);
    const parsed = Number.parseInt(String(raw ?? DEFAULT_RATE_LIMIT), 10);
    return Number.isFinite(parsed) ? parsed : DEFAULT_RATE_LIMIT;
  };
  return {
    remaining: parseLimitHeader('modelscope-ratelimit-requests-remaining'),
    limit: parseLimitHeader('modelscope-ratelimit-requests-limit'),
    modelRemaining: parseLimitHeader('modelscope-ratelimit-model-requests-remaining'),
    modelLimit: parseLimitHeader('modelscope-ratelimit-model-requests-limit'),
  };
}

function classifyUpstreamImageError(status, errorBody = '') {
  if (status !== 400) return null;
  const lower = String(errorBody || '').toLowerCase();
  const hasImageMarker = [
    'image',
    'vision',
    'multimodal',
    'image_url',
    'input_image',
    'not support',
    'not_supported',
  ].some((keyword) => lower.includes(keyword));
  if (!hasImageMarker) return null;

  const hasFormatMarker = [
    'data:image',
    'base64',
    'invalid image',
    'invalid_image',
    'invalid image_url',
    'invalid_image_url',
    'image_url.url',
    'unsupported image format',
    'unsupported_format',
    'format not supported',
  ].some((keyword) => lower.includes(keyword));
  if (hasFormatMarker) return 'image_input_format';

  const hasCapabilityMarker = [
    'vision not supported',
    'multimodal not supported',
    'does not support image',
    'model not support image',
    'model does not support image',
  ].some((keyword) => lower.includes(keyword));
  if (hasCapabilityMarker) return 'model_capability';

  return 'image_generic';
}

function createUpstreamError({ status, model, code, message, imageErrorKind = null }) {
  const err = new Error(message || `AI API error (${status}) [model:${model}]`);
  err.status = status;
  err.model = model;
  err.code = code || 'AI_UPSTREAM_ERROR';
  if (imageErrorKind) {
    err.imageErrorKind = imageErrorKind;
  }
  return err;
}

/**
 * 支持 Abort 且正常完成后主动清理监听器的 sleep。
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createStructuredAbortError(signal.reason || 'aborted'));
      return;
    }

    let onAbort = null;
    const timer = setTimeout(() => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);

    if (signal) {
      onAbort = () => {
        clearTimeout(timer);
        reject(createStructuredAbortError(signal.reason || 'aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createStructuredAbortError(signal.reason || 'aborted');
  }
}

function findNextFallbackIndex(orderedModels, currentIndex, visitedModels) {
  let cursor = currentIndex;
  while (cursor < orderedModels.length - 1) {
    const candidateIndex = getNextAvailableModelIndex(orderedModels, cursor);
    if (candidateIndex === -1 || candidateIndex <= cursor || candidateIndex >= orderedModels.length) {
      return -1;
    }
    if (!visitedModels.has(orderedModels[candidateIndex])) {
      return candidateIndex;
    }
    cursor = candidateIndex;
  }
  return -1;
}

/**
 * Execute an AI request with abort support, SSRF validation, bounded retry, and frozen model fallback plan.
 *
 * @param {Object} options
 * @param {Object} options.env - Environment / AIRuntimeConfig
 * @param {number} [options.modelIndex=0] - Starting model index
 * @param {AbortSignal} [options.signal] - Abort signal
 * @param {Function} options.requestFn - ({ model, apiKey, apiUrl, signal }) => Promise<Response>
 * @returns {Promise<{ response: Response, model: string, switched: boolean, rateLimit: Object, retryCount: number }>}
 */
export async function executeAIRequest({ env, modelIndex = 0, signal, requestFn }) {
  throwIfAborted(signal);

  const { AI_API_KEY, AI_API_URL, AI_MODELS, AI_MODEL, AI_MODEL_SWITCH_THRESHOLD } = env || {};
  const threshold = Math.max(1, Math.trunc(parseNumberValue(AI_MODEL_SWITCH_THRESHOLD, 5)));
  const healthWindow = parseHealthWindow(env?.AI_MODEL_HEALTH_WINDOW);

  // 对齐 config-schema 规范键名，同时兼容历史键名 AI_RETRY_ATTEMPTS / AI_RETRY_JITTER_MS
  const rawMaxRetries = env?.AI_RETRY_MAX_RETRIES ?? env?.AI_RETRY_ATTEMPTS;
  const retryAttempts = Math.max(0, Math.trunc(parseNumberValue(rawMaxRetries, 0)));
  const retryBaseDelayMs = Math.max(0, parseNumberValue(env?.AI_RETRY_BASE_DELAY_MS, 0));
  const retryBackoffMultiplier = Math.max(
    1,
    parseNumberValue(env?.AI_RETRY_BACKOFF_MULTIPLIER, 2)
  );
  const retryMaxDelayMs = Math.max(0, parseNumberValue(env?.AI_RETRY_MAX_DELAY_MS, 30000));
  const retryEnableJitter =
    env?.AI_RETRY_ENABLE_JITTER !== undefined
      ? parseBooleanFlag(env.AI_RETRY_ENABLE_JITTER, false)
      : false;
  const explicitJitterMs = Math.max(0, parseNumberValue(env?.AI_RETRY_JITTER_MS, 0));

  const computeRetryDelay = (attempt) => {
    const exponential = retryBaseDelayMs * retryBackoffMultiplier ** attempt;
    let jitter = 0;
    if (retryEnableJitter) {
      jitter =
        explicitJitterMs > 0
          ? explicitJitterMs
          : retryBaseDelayMs > 0
            ? Math.floor(Math.random() * Math.min(250, retryBaseDelayMs))
            : 0;
    } else if (explicitJitterMs > 0) {
      jitter = explicitJitterMs;
    }
    const rawDelay = exponential + jitter;
    return retryMaxDelayMs > 0 ? Math.min(rawDelay, retryMaxDelayMs) : rawDelay;
  };

  // 解析并冻结本请求的候选模型执行计划（单次排序，杜绝切换时索引漂移）
  const models = parseModels(AI_MODELS);
  if (models.length === 0 && AI_MODEL) {
    models.push(AI_MODEL);
  }
  const orderedModels = Object.freeze([...resolveModelOrder(models, env)]);

  if (!AI_API_KEY || !AI_API_URL || orderedModels.length === 0) {
    const missingErr = new Error(MSG.AI.CONFIG_MISSING);
    missingErr.code = 'AI_CONFIG_MISSING';
    throw missingErr;
  }

  const cleanApiUrl = String(AI_API_URL).trim().replace(/\/+$/, '');
  // SSRF 防护：携带 API Key 发起任何出站请求前校验外部 URL 安全性
  assertSafeExternalUrl(cleanApiUrl);

  const boundedStartIndex = Math.max(
    0,
    Math.min(Math.trunc(Number(modelIndex) || 0), orderedModels.length - 1)
  );
  let activeIndex = boundedStartIndex;
  if (!isModelAvailable(orderedModels[activeIndex])) {
    const nextIndex = getNextAvailableModelIndex(orderedModels, activeIndex);
    if (nextIndex !== -1 && nextIndex < orderedModels.length) {
      activeIndex = nextIndex;
    }
  }

  const visitedModels = new Set();
  let totalRetryCount = 0;

  while (activeIndex >= 0 && activeIndex < orderedModels.length) {
    throwIfAborted(signal);
    const currentModel = orderedModels[activeIndex];
    if (!currentModel || visitedModels.has(currentModel)) {
      break;
    }
    visitedModels.add(currentModel);

    const requestStartedAt = Date.now();
    let response = null;
    let terminalAttemptError = null;
    let encounteredRateLimit = false;
    let attempt = 0;

    while (true) {
      throwIfAborted(signal);
      try {
        response = await requestFn({
          model: currentModel,
          apiKey: AI_API_KEY,
          apiUrl: cleanApiUrl,
          signal,
        });

        // 拦截 3xx 重定向（配合 redirect: 'manual' 阻止经重定向跳往内网）
        if (response.status >= 300 && response.status < 400) {
          await cancelResponseBodySafely(response);
          throw createUpstreamError({
            status: response.status,
            model: currentModel,
            code: 'AI_REDIRECT_BLOCKED',
            message: `AI API redirect blocked (${response.status}) [model:${currentModel}]`,
          });
        }

        if (!response.ok) {
          const status = response.status;

          // 429：有备模时立刻跳出重试循环切备模；无备模时按退避策略重试当前模型
          if (status === 429) {
            const nextIdx = findNextFallbackIndex(orderedModels, activeIndex, visitedModels);
            if (nextIdx === -1 && attempt < retryAttempts) {
              await cancelResponseBodySafely(response);
              if (!encounteredRateLimit) {
                markModelRateLimited(currentModel);
                encounteredRateLimit = true;
              }
              const delay = computeRetryDelay(attempt);
              totalRetryCount += 1;
              await sleep(delay, signal);
              attempt += 1;
              continue;
            }
          }

          if (SAME_MODEL_RETRYABLE_STATUSES.has(status) && attempt < retryAttempts) {
            await cancelResponseBodySafely(response);
            const delay = computeRetryDelay(attempt);
            totalRetryCount += 1;
            await sleep(delay, signal);
            attempt += 1;
            continue;
          }
        }

        break;
      } catch (error) {
        if (signal?.aborted) {
          const latency = Date.now() - requestStartedAt;
          recordModelHealth(currentModel, { ok: false, latencyMs: latency }, healthWindow);
          throw createStructuredAbortError(signal.reason || 'aborted');
        }

        if (
          error?.code === 'AI_REDIRECT_BLOCKED' ||
          error?.code === 'UPSTREAM_REDIRECT_BLOCKED'
        ) {
          const latency = Date.now() - requestStartedAt;
          recordModelHealth(currentModel, { ok: false, latencyMs: latency }, healthWindow);
          throw error;
        }

        const classification = classifyAIError(error);
        if (!classification.retryable || attempt >= retryAttempts) {
          terminalAttemptError = error;
          break;
        }

        const delay = computeRetryDelay(attempt);
        totalRetryCount += 1;
        await sleep(delay, signal);
        attempt += 1;
      }
    }

    const latency = Date.now() - requestStartedAt;

    // 1. 网络/超时/5xx 抛出异常耗尽当前模型重试后，尝试切换到冻结计划中的下一个健康备模
    if (terminalAttemptError) {
      recordModelHealth(currentModel, { ok: false, latencyMs: latency }, healthWindow);
      const classification = classifyAIError(terminalAttemptError);
      const nextIdx = classification.retryable
        ? findNextFallbackIndex(orderedModels, activeIndex, visitedModels)
        : -1;
      if (nextIdx !== -1) {
        throwIfAborted(signal);
        aiLogger.warn('[AI][ModelFallback]', {
          fromModel: currentModel,
          toModel: orderedModels[nextIdx],
          reason: classification.isNetworkError ? 'network_error' : `error_${classification.status}`,
        });
        activeIndex = nextIdx;
        continue;
      }
      throw terminalAttemptError;
    }

    recordModelHealth(currentModel, { ok: Boolean(response?.ok), latencyMs: latency }, healthWindow);
    const rateLimit = getRateLimitStatus(response);

    // 2. 2xx 成功响应：若剩余配额低于阈值，仅标记当前模型进入冷却供**下次**请求避让，绝不取消并丢弃已生成的 200 响应！
    if (response.ok) {
      if (rateLimit.modelRemaining < threshold) {
        markModelRateLimited(currentModel);
        aiLogger.warn('[AI][ModelLowQuotaCooldown]', {
          model: currentModel,
          modelRemaining: rateLimit.modelRemaining,
          threshold,
        });
      }
      return {
        response,
        model: currentModel,
        switched: activeIndex > 0,
        rateLimit,
        retryCount: totalRetryCount,
      };
    }

    // 3. 429 限流切换备模
    if (response.status === 429) {
      if (!encounteredRateLimit) {
        markModelRateLimited(currentModel);
        encounteredRateLimit = true;
      }
      const nextIdx = findNextFallbackIndex(orderedModels, activeIndex, visitedModels);
      if (nextIdx !== -1) {
        await cancelResponseBodySafely(response);
        throwIfAborted(signal);
        aiLogger.warn('[AI][ModelFallback]', {
          fromModel: currentModel,
          toModel: orderedModels[nextIdx],
          reason: 'rate_limit_429',
        });
        activeIndex = nextIdx;
        continue;
      }

      const errorBody = await response.text().catch(() => '');
      aiLogger.error(
        '[AI] Upstream 429 error:',
        { model: currentModel, status: 429, body: errorBody },
        { maxLength: 600 }
      );
      throw createUpstreamError({
        status: 429,
        model: currentModel,
        code: 'AI_UPSTREAM_RATE_LIMITED',
        message: `AI API error (429) [model:${currentModel}]`,
      });
    }

    // 4. 408/425/5xx 在当前模型重试耗尽后，自动降级切换至下一个健康备模
    if (RETRYABLE_HTTP_STATUSES.has(response.status)) {
      const nextIdx = findNextFallbackIndex(orderedModels, activeIndex, visitedModels);
      if (nextIdx !== -1) {
        await cancelResponseBodySafely(response);
        throwIfAborted(signal);
        aiLogger.warn('[AI][ModelFallback]', {
          fromModel: currentModel,
          toModel: orderedModels[nextIdx],
          reason: `upstream_http_${response.status}`,
        });
        activeIndex = nextIdx;
        continue;
      }
    }

    // 5. 非可切换错误或所有备模均已耗尽
    const errorBody = await response.text().catch(() => '');
    const imageErrorKind = classifyUpstreamImageError(response.status, errorBody);
    aiLogger.error(
      '[AI] Upstream API error:',
      { model: currentModel, status: response.status, body: errorBody },
      { maxLength: 600 }
    );
    throw createUpstreamError({
      status: response.status,
      model: currentModel,
      code: response.status === 400 ? 'AI_UPSTREAM_BAD_REQUEST' : 'AI_UPSTREAM_ERROR',
      message: `AI API error (${response.status}) [model:${currentModel}]`,
      imageErrorKind,
    });
  }

  throw new Error(
    `AI model switch exhausted (${visitedModels.size}/${orderedModels.length}), all models unavailable`
  );
}
