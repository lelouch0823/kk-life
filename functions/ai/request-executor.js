/**
 * AI Request Executor
 *
 * Unified executor for AI provider requests with:
 * - Abort-aware fetch and retry
 * - Model selection and rate-limit switch recursion
 * - Normalized result metadata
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
import { classifyAIError } from './retry-manager.js';
import { createStructuredAbortError } from './request-context.js';
import { getRateLimitStatus } from '../utils/ai-utils.js';
import { assertSafeExternalUrl } from '../lib/hono/_shared/url-security.js';
import { serializeLogSafe } from './log-safe-serializer.js';

async function cancelResponseBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // 忽略已关闭或不可取消流的清理异常
  }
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
 * Sleep with abort support
 * @param {number} ms - Milliseconds to sleep
 * @param {AbortSignal} signal - Optional abort signal
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createStructuredAbortError(signal.reason || 'aborted'));
      return;
    }

    const timer = setTimeout(resolve, ms);

    if (signal) {
      const onAbort = () => {
        clearTimeout(timer);
        reject(createStructuredAbortError(signal.reason || 'aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Check if signal is aborted and throw if so
 * @param {AbortSignal} signal - Abort signal to check
 * @throws {AbortError} If signal is aborted
 */
function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createStructuredAbortError(signal.reason || 'aborted');
  }
}

/**
 * Execute an AI request with abort support, SSRF validation, retry, and model switching
 *
 * @param {Object} options
 * @param {Object} options.env - Environment variables
 * @param {number} options.modelIndex - Current model index
 * @param {AbortSignal} [options.signal] - Abort signal
 * @param {Function} options.requestFn - Request function ({ model, apiKey, apiUrl, signal }) => Promise<Response>
 * @param {number} [options._depth] - Recursion depth for model switching
 * @returns {Promise<{ response: Response, model: string, switched: boolean, rateLimit: Object, retryCount: number }>}
 */
export async function executeAIRequest({ env, modelIndex, signal, requestFn, _depth = 0 }) {
  // Preflight abort check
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

  // Parse model list
  const models = parseModels(AI_MODELS);
  if (models.length === 0 && AI_MODEL) {
    models.push(AI_MODEL);
  }
  const orderedModels = resolveModelOrder(models, env);

  if (!AI_API_KEY || !AI_API_URL || orderedModels.length === 0) {
    const missingErr = new Error(MSG.AI.CONFIG_MISSING);
    missingErr.code = 'AI_CONFIG_MISSING';
    throw missingErr;
  }

  const cleanApiUrl = String(AI_API_URL).trim().replace(/\/+$/, '');
  // SSRF 防护：携带 API Key 发起任何出站请求前校验外部 URL 安全性
  assertSafeExternalUrl(cleanApiUrl);

  // 递归深度保护：防止无限模型切换
  if (_depth >= orderedModels.length) {
    throw new Error(
      `AI model switch recursion depth exceeded (${_depth}/${orderedModels.length}), all models exhausted`
    );
  }

  // Smart model selection
  let activeIndex = modelIndex;
  if (!isModelAvailable(orderedModels[activeIndex])) {
    const nextIndex = getNextAvailableModelIndex(orderedModels, activeIndex);
    if (nextIndex !== -1) {
      activeIndex = nextIndex;
    }
  }

  const currentModel = orderedModels[activeIndex];
  let retryCount = 0;

  // Execute request
  const requestStartedAt = Date.now();
  let response;
  let encounteredRateLimit = false;

  try {
    // Retry loop with abort support
    let attempt = 0;
    while (true) {
      // Check abort before each attempt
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
          await cancelResponseBody(response);
          throw createUpstreamError({
            status: response.status,
            model: currentModel,
            code: 'AI_REDIRECT_BLOCKED',
            message: `AI API redirect blocked (${response.status}) [model:${currentModel}]`,
          });
        }

        // Check if response is retryable error (5xx, 429)
        if (!response.ok) {
          const status = response.status;
          const retryableStatuses = new Set([408, 409, 425, 500, 502, 503, 504]);

          // Keep immediate model switch behavior for 429 only when a fallback model exists.
          // Otherwise preserve the configured backoff retry behavior on the current model.
          if (status === 429) {
            const nextIndex = getNextAvailableModelIndex(orderedModels, activeIndex);
            if (nextIndex === -1 && attempt < retryAttempts) {
              await cancelResponseBody(response);
              if (!encounteredRateLimit) {
                markModelRateLimited(currentModel);
                encounteredRateLimit = true;
              }
              const delay = computeRetryDelay(attempt);
              retryCount += 1;
              await sleep(delay, signal);
              attempt += 1;
              continue;
            }
          }

          if (retryableStatuses.has(status) && attempt < retryAttempts) {
            await cancelResponseBody(response);
            const delay = computeRetryDelay(attempt);
            retryCount += 1;
            await sleep(delay, signal);
            attempt += 1;
            continue;
          }
        }

        break; // Success or non-retryable error, exit retry loop
      } catch (error) {
        // Check if aborted during fetch
        if (signal?.aborted) {
          throw createStructuredAbortError(signal.reason || 'aborted');
        }

        if (error?.code === 'AI_REDIRECT_BLOCKED') {
          throw error;
        }

        const classification = classifyAIError(error);
        if (!classification.retryable || attempt >= retryAttempts) {
          throw error;
        }

        // Calculate backoff delay
        const delay = computeRetryDelay(attempt);
        retryCount += 1;

        // Wait with abort support
        await sleep(delay, signal);

        attempt += 1;
      }
    }
  } catch (error) {
    const latency = Date.now() - requestStartedAt;
    recordModelHealth(currentModel, { ok: false, latencyMs: latency }, healthWindow);
    throw error;
  }

  const latency = Date.now() - requestStartedAt;
  recordModelHealth(currentModel, { ok: response.ok, latencyMs: latency }, healthWindow);

  // Check rate limit status
  const rateLimit = getRateLimitStatus(response);

  // Low quota warning switch
  if (rateLimit.modelRemaining < threshold) {
    markModelRateLimited(currentModel);
    const nextIndex = getNextAvailableModelIndex(orderedModels, activeIndex);
    if (nextIndex !== -1) {
      await cancelResponseBody(response);
      // Check abort before model switch
      throwIfAborted(signal);

      console.warn(
        `[AI] Model ${currentModel} low quota (${rateLimit.modelRemaining}), switching...`
      );
      const switchedResult = await executeAIRequest({
        env,
        modelIndex: nextIndex,
        signal,
        requestFn,
        _depth: _depth + 1,
      });
      return {
        ...switchedResult,
        retryCount: retryCount + (switchedResult.retryCount || 0),
      };
    }
  }

  // 429 rate limit switch
  if (!response.ok && response.status === 429) {
    if (!encounteredRateLimit) {
      markModelRateLimited(currentModel);
      encounteredRateLimit = true;
    }
    const nextIndex = getNextAvailableModelIndex(orderedModels, activeIndex);
    if (nextIndex !== -1) {
      await cancelResponseBody(response);
      // Check abort before model switch
      throwIfAborted(signal);

      console.warn(`[AI] Model ${currentModel} 429 rate limited, switching...`);
      const switchedResult = await executeAIRequest({
        env,
        modelIndex: nextIndex,
        signal,
        requestFn,
        _depth: _depth + 1,
      });
      return {
        ...switchedResult,
        retryCount: retryCount + (switchedResult.retryCount || 0),
      };
    }

    const errorBody = await response.text().catch(() => '');
    console.error(
      '[AI] Upstream 429 error:',
      serializeLogSafe({
        payload: { model: currentModel, status: 429, body: errorBody },
        maxLength: 600,
      }).serialized
    );
    throw createUpstreamError({
      status: 429,
      model: currentModel,
      code: 'AI_UPSTREAM_RATE_LIMITED',
      message: `AI API error (429) [model:${currentModel}]`,
    });
  }

  // Non-OK response
  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    const imageErrorKind = classifyUpstreamImageError(response.status, errorBody);
    console.error(
      '[AI] Upstream API error:',
      serializeLogSafe({
        payload: { model: currentModel, status: response.status, body: errorBody },
        maxLength: 600,
      }).serialized
    );
    throw createUpstreamError({
      status: response.status,
      model: currentModel,
      code: response.status === 400 ? 'AI_UPSTREAM_BAD_REQUEST' : 'AI_UPSTREAM_ERROR',
      message: `AI API error (${response.status}) [model:${currentModel}]`,
      imageErrorKind,
    });
  }

  return {
    response,
    model: currentModel,
    switched: activeIndex > 0,
    rateLimit,
    retryCount,
  };
}
