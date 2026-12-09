import { createAIRateLimitManager } from '../../../ai/rate-limit-manager.js';
import { createAIConfigService } from '../../../services/AIConfigService.js';

const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024; // 8MB 请求体硬上限
const REPORT_BASELINE_TOKENS = 1500;
const IMAGE_TOKEN_WEIGHT = 500;
const CJK_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;

function estimateTextTokens(text = '') {
  const str = String(text || '');
  if (!str) return 0;
  const cjkCount = (str.match(CJK_REGEX) || []).length;
  const otherCount = str.length - cjkCount;
  return cjkCount * 2.5 + otherCount / 4;
}

export function estimateTokensFromBody(body = {}, routePath = '') {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let total = 0;

  for (const message of messages) {
    if (typeof message?.content === 'string') {
      total += estimateTextTokens(message.content);
    } else if (Array.isArray(message?.content)) {
      for (const part of message.content) {
        if (part?.type === 'image_url') {
          total += IMAGE_TOKEN_WEIGHT;
        } else if (typeof part?.text === 'string') {
          total += estimateTextTokens(part.text);
        }
      }
    } else if (message?.content && typeof message.content === 'object') {
      if (message.content.type === 'image_url') {
        total += IMAGE_TOKEN_WEIGHT;
      } else if (typeof message.content.text === 'string') {
        total += estimateTextTokens(message.content.text);
      }
    }
  }

  if (body?.context && typeof body.context === 'object') {
    try {
      const ctxStr = JSON.stringify(body.context);
      if (ctxStr && ctxStr !== '{}') {
        total += estimateTextTokens(ctxStr);
      }
    } catch {
      // ignore unserializable context
    }
  }

  const normalizedPath = String(routePath || '').toLowerCase();
  if (normalizedPath.endsWith('/report') || normalizedPath.includes('/ai/report')) {
    total = Math.max(total, REPORT_BASELINE_TOKENS);
  }

  return Math.max(1, Math.ceil(total));
}

function hasImageBearingMessage(body = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages.some(
    (message) =>
      (Array.isArray(message?.content) &&
        message.content.some((part) => part?.type === 'image_url')) ||
      (message?.content &&
        typeof message.content === 'object' &&
        message.content.type === 'image_url')
  );
}

function getKV(env = {}) {
  return env.AI_KV || env.KV || env.RATE_LIMIT_KV || null;
}

function isTestQuotaHeaderAllowed(env = {}) {
  const environment = String(env?.ENVIRONMENT || '').trim().toLowerCase();
  return environment === 'development' || environment === 'test';
}

async function readBoundedJsonBody(req, maxBytes) {
  const contentLengthHeader = req.header('content-length');
  if (contentLengthHeader !== undefined && contentLengthHeader !== null && contentLengthHeader !== '') {
    const declaredLength = Number.parseInt(String(contentLengthHeader), 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return { tooLarge: true, body: {} };
    }
  }

  const cloned = req.raw.clone();
  if (!cloned.body) {
    return { tooLarge: false, body: {} };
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
          return { tooLarge: true, body: {} };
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
    return { tooLarge: false, body: {} };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const parsed = JSON.parse(new TextDecoder().decode(merged));
    return { tooLarge: false, body: parsed && typeof parsed === 'object' ? parsed : {} };
  } catch {
    return { tooLarge: false, body: {} };
  }
}

export function createAIRateLimitMiddleware(options = {}) {
  const createManager = options.createManager || ((deps) => createAIRateLimitManager(deps));
  const resolveConfig =
    options.resolveConfig ||
    (async (c) => {
      if (c.env?.DB) {
        const configService = createAIConfigService(c.env.DB, c.env);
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
    const { tooLarge, body } = await readBoundedJsonBody(c.req, maxBodyBytes);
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
    c.set('aiRequestBody', body);

    const kv = getKV(c.env);
    const testDenyReason = c.req.header('x-test-ai-quota-deny');
    const config = await resolveConfig(c);
    if (!config?.enabled || !kv) {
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

    const manager = createManager({ kv, now: options.now });
    const result = await manager.checkAndConsume({
      userId: c.get('user')?.id || c.req.header('CF-Connecting-IP') || 'anonymous',
      requestsPerMinute: config.requestsPerMinute,
      estimatedTokens: estimateTokensFromBody(body, c.req.path),
      tokensPerDay: config.tokensPerDay,
      imageRequestsPerMinute: config.imageRequestsPerMinute,
      imageBearing: hasImageBearingMessage(body),
    });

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
