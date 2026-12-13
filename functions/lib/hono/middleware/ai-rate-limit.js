import { createAIRateLimitManager } from '../../../ai/rate-limit-manager.js';
import { createAIConfigService } from '../../../services/AIConfigService.js';
import {
  estimateTokensFromBody,
  hasImageBearingMessage,
} from '../../../ai/token-estimator.js';
import { aiLogger } from '../../../ai/logger.js';

export { estimateTokensFromBody };

const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024; // 8MB 请求体硬上限

function getKV(env = {}) {
  return env.AI_KV || env.KV || env.RATE_LIMIT_KV || null;
}

function getAtomicD1(env = {}) {
  const db = env?.DB;
  if (db && typeof db.prepare === 'function' && typeof db.batch === 'function') {
    return db;
  }
  return null;
}

function isReportPath(routePath = '') {
  const normalized = String(routePath || '').toLowerCase();
  return normalized.endsWith('/report') || normalized.includes('/ai/report');
}

function isTestQuotaHeaderAllowed(env = {}) {
  const environment = String(env?.ENVIRONMENT || '').trim().toLowerCase();
  return environment === 'development' || environment === 'test';
}

async function readBoundedJsonBody(req, maxBytes) {
  const contentLengthHeader = req.header('content-length');
  if (
    contentLengthHeader !== undefined &&
    contentLengthHeader !== null &&
    contentLengthHeader !== ''
  ) {
    const declaredLength = Number.parseInt(String(contentLengthHeader), 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return { tooLarge: true, parseError: false, body: {} };
    }
  }

  const cloned = req.raw.clone();
  if (!cloned.body) {
    return { tooLarge: false, parseError: false, body: {} };
  }

  const reader = cloned.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { tooLarge: true, parseError: false, body: {} };
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock?.();
    } catch {
      // ignore lock release failure
    }
  }

  if (totalBytes === 0) {
    return { tooLarge: false, parseError: false, body: {} };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const rawText = new TextDecoder().decode(merged);
  if (!rawText.trim()) {
    return { tooLarge: false, parseError: false, body: {} };
  }

  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { tooLarge: false, parseError: true, body: null };
    }
    return { tooLarge: false, parseError: false, body: parsed };
  } catch {
    return { tooLarge: false, parseError: true, body: null };
  }
}

export function createAIRateLimitMiddleware(options = {}) {
  const createManager = options.createManager || ((deps) => createAIRateLimitManager(deps));
  const resolveConfig =
    options.resolveConfig ||
    (async (c) => {
      if (c.env?.DB) {
        const configService = c.get('aiConfigService') || createAIConfigService(c.env.DB, c.env);
        c.set('aiConfigService', configService);
        return configService.resolveRateLimitConfig();
      }
      return {
        enabled: String(c.env?.AI_RATE_LIMIT_ENABLED || 'true') !== 'false',
        requestsPerMinute: Number(c.env?.AI_RATE_LIMIT_RPM || 60),
        tokensPerDay: Number(c.env?.AI_RATE_LIMIT_TPD || 100000),
        imageRequestsPerMinute: Number(c.env?.AI_RATE_LIMIT_IMAGE_RPM || 20),
      };
    });

  return async (c, next) => {
    const maxBodyBytes = Math.max(
      1024,
      Number(options.maxBodyBytes || c.env?.AI_MAX_BODY_BYTES || DEFAULT_MAX_BODY_BYTES)
    );
    const { tooLarge, parseError, body } = await readBoundedJsonBody(c.req, maxBodyBytes);
    if (tooLarge) {
      return c.json(
        {
          success: false,
          error: 'AI request payload too large',
          code: 'payload_too_large',
        },
        413
      );
    }
    if (parseError) {
      return c.json(
        {
          success: false,
          error: 'Invalid JSON request body',
          code: 'invalid_json',
        },
        400
      );
    }
    c.set('aiRequestBody', body);

    const db = getAtomicD1(c.env);
    const kv = getKV(c.env);
    const testDenyReason = c.req.header('x-test-ai-quota-deny');
    const config = await resolveConfig(c);
    if (!config?.enabled || (!db && !kv)) {
      return next();
    }

    // 仅在 development / test 环境启用测试拒绝 header，严禁在 preview 或 production 生效
    if (testDenyReason && isTestQuotaHeaderAllowed(c.env)) {
      c.header('X-AI-RateLimit-Requests-Limit', String(config.requestsPerMinute));
      c.header('X-AI-RateLimit-Requests-Remaining', '0');
      c.header('X-AI-RateLimit-Tokens-Limit', String(config.tokensPerDay));
      c.header('X-AI-RateLimit-Tokens-Remaining', '0');
      return c.json(
        {
          success: false,
          error: 'AI quota exceeded',
          code: testDenyReason,
        },
        429
      );
    }

    let result;
    try {
      const manager = createManager({ db, kv, now: options.now });
      result = await manager.checkAndConsume({
        userId: c.get('user')?.id || c.req.header('CF-Connecting-IP') || 'anonymous',
        requestsPerMinute: config.requestsPerMinute,
        estimatedTokens: estimateTokensFromBody(body, c.req.path),
        tokensPerDay: config.tokensPerDay,
        imageRequestsPerMinute: config.imageRequestsPerMinute,
        imageBearing: hasImageBearingMessage(body),
      });
    } catch (error) {
      aiLogger.warn('[AI RateLimit]', {
        event: 'quota_storage_error',
        path: c.req.path,
        message: error?.message || String(error),
      });
      if (isReportPath(c.req.path)) {
        return c.json(
          {
            success: false,
            error: 'AI quota service temporarily unavailable',
            code: 'quota_unavailable',
          },
          503
        );
      }
      c.header('X-AI-RateLimit-Degraded', '1');
      c.set('aiQuotaDecision', {
        allowed: true,
        degraded: true,
        reason: 'storage_degraded',
      });
      return next();
    }

    c.set('aiQuotaDecision', result);
    c.header('X-AI-RateLimit-Requests-Limit', String(config.requestsPerMinute));
    c.header('X-AI-RateLimit-Requests-Remaining', String(result.remaining?.requests ?? 0));
    c.header('X-AI-RateLimit-Tokens-Limit', String(config.tokensPerDay));
    c.header('X-AI-RateLimit-Tokens-Remaining', String(result.remaining?.tokens ?? 0));

    if (!result.allowed) {
      return c.json(
        {
          success: false,
          error: 'AI quota exceeded',
          code: result.reason,
          quotaDecision: result.reason,
        },
        429
      );
    }

    return next();
  };
}

export const aiRateLimitMiddleware = createAIRateLimitMiddleware();
