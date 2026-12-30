/**
 * AI 路由层
 * 仅负责参数校验（Zod + SSRF）、中间件编排、响应格式化与审计事件调度
 * 业务逻辑已下沉到 Service 层：
 * - AIService: /chat 和 /stream 核心流程
 * - AIReportService: /report 数据聚合
 * - AIConfigService: 配置解析逻辑
 */

import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { MSG } from '../../../../api/utils/messages.js';
import { requireAnyPermission, requirePermission } from '../../middleware/auth.js';
import { AI_BASE_PERMISSIONS } from '../../_shared/data-scope.js';
import { ForbiddenError } from '../../errors.js';
import { getRequestDataScope } from './orders/authz-helpers.js';
import { aiRateLimitMiddleware } from '../../middleware/ai-rate-limit.js';
import { assertSafeExternalUrl } from '../../_shared/url-security.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { AIChatRequestSchema, AIStreamRequestSchema } from '../../schemas/ai.js';
import { createAIService } from '../../../../services/AIService.js';
import { createAIReportService } from '../../../../services/AIReportService.js';
import { createAIConfigService } from '../../../../services/AIConfigService.js';
import { aiLogger } from '../../../../ai/logger.js';

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/report',
    domain: 'ai',
    action: 'ai.report.generate',
    severity: 'high',
    targetType: 'ai_report',
  },
]);

function assertSafeImageUrlsInMessages(messages = []) {
  for (const msg of messages) {
    if (!Array.isArray(msg?.content)) continue;
    for (const part of msg.content) {
      if (part?.type !== 'image_url') continue;
      const url = String(part?.image_url?.url || '').trim();
      if (/^https:\/\//i.test(url)) {
        assertSafeExternalUrl(url, { allowHttp: false });
      }
    }
  }
}

function validateAndNormalizeChatBody(rawBody, schema) {
  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error?.issues?.[0];
    const message = firstIssue?.message || 'AI 请求体格式无效';
    return { ok: false, error: message };
  }
  try {
    assertSafeImageUrlsInMessages(parsed.data.messages);
  } catch (err) {
    return { ok: false, error: err?.message || '不安全的图片 URL' };
  }
  return { ok: true, data: parsed.data };
}

async function resolveRequestBody(c) {
  const preRead = c.get('aiRequestBody');
  if (preRead !== undefined) return { ok: true, body: preRead };
  try {
    return { ok: true, body: await c.req.json() };
  } catch {
    return { ok: false, error: 'Invalid JSON request body' };
  }
}

function resolveRequestConfigService(c) {
  const existing = c.get('aiConfigService');
  if (existing) return existing;
  const service = createAIConfigService(c.env.DB, c.env);
  c.set('aiConfigService', service);
  return service;
}

function buildSafeStreamErrorPayload(err) {
  if (err?.code === 'AI_CONFIG_MISSING') {
    return {
      code: 'AI_CONFIG_MISSING',
      type: 'model_error',
      message: MSG.AI.CONFIG_MISSING,
    };
  }
  if (
    err?.code === 'AI_REDIRECT_BLOCKED' ||
    err?.statusCode === 400 ||
    err?.name === 'BadRequestError'
  ) {
    return {
      code: err?.code || 'AI_CONFIG_INVALID',
      type: 'model_error',
      message: 'AI 服务配置无效，请联系管理员检查配置。',
    };
  }
  if (err?.code === 'AI_UPSTREAM_RATE_LIMITED' || err?.status === 429) {
    return {
      code: 'AI_UPSTREAM_RATE_LIMITED',
      type: 'model_error',
      message: 'AI 服务当前繁忙，请稍后重试。',
    };
  }
  if (err?.imageErrorKind === 'image_input_format') {
    return {
      code: 'AI_IMAGE_INPUT_UNSUPPORTED',
      type: 'input_error',
      message: '当前模型不接受该图片输入格式，请优先使用 JPG/PNG 或更换模型。',
    };
  }
  if (err?.imageErrorKind === 'model_capability' || err?.imageErrorKind === 'image_generic') {
    return {
      code: 'AI_MODEL_IMAGE_UNSUPPORTED',
      type: 'model_error',
      message: '当前模型不支持识别图片，请移除图片或切换支持多模态的模型。',
    };
  }
  if (
    err instanceof TypeError ||
    /fetch failed|network|timeout/i.test(String(err?.message || ''))
  ) {
    return {
      code: 'AI_NETWORK_ERROR',
      type: 'network_error',
      message: 'AI 服务连接异常或超时，请稍后重试。',
    };
  }
  return {
    code: err?.code || 'AI_STREAM_ERROR',
    type: 'model_error',
    message: 'AI 服务响应异常，请稍后重试。',
  };
}

const app = new Hono();

/**
 * POST /chat - AI 聊天 (非流式)
 */
app.post('/chat', requireAnyPermission(AI_BASE_PERMISSIONS), aiRateLimitMiddleware, async (c) => {
  const { env } = c;
  const bodyResult = await resolveRequestBody(c);
  if (!bodyResult.ok) {
    return c.json({ success: false, error: bodyResult.error, code: 'BAD_REQUEST' }, 400);
  }
  const validated = validateAndNormalizeChatBody(bodyResult.body, AIChatRequestSchema);
  if (!validated.ok) {
    return c.json({ success: false, error: validated.error, code: 'BAD_REQUEST' }, 400);
  }
  const body = validated.data;

  const configService = resolveRequestConfigService(c);
  const runtimeEnv = await configService.resolveRuntimeEnv();

  const aiService = createAIService(env.DB);
  const result = await aiService.handleChat({
    body,
    runtimeEnv,
    user: c.get('user'),
    c,
    quotaDecision: c.get('aiQuotaDecision'),
  });

  if (result.blocked) {
    return c.json({ success: false, error: result.error }, 400);
  }

  // 严格通过 c.json 响应，保留 traceIdMiddleware / aiRateLimitMiddleware 注入的所有标准响应头，
  // 并保持 { success: true, message: 'Success', data: { message } } 前端兼容信封
  return c.json({
    success: true,
    message: 'Success',
    data: { message: result.message },
  });
});

/**
 * POST /report - AI 报告生成（高敏全盘数据聚合，强审计：保留 stats:read + global + canViewCost）
 */
app.post('/report', requirePermission('stats:read'), aiRateLimitMiddleware, async (c) => {
  const { env } = c;
  const scope = getRequestDataScope(c);
  if (scope.mode !== 'global' || !scope.canViewCost) {
    throw new ForbiddenError('经营分析报告包含全网营收与毛利数据，仅总部管理人员可生成');
  }

  const configService = resolveRequestConfigService(c);
  const runtimeEnv = await configService.resolveRuntimeEnv();

  const reportService = createAIReportService(env.DB);
  const html = await reportService.generateReport(runtimeEnv, {
    user: c.get('user'),
    c,
    quotaDecision: c.get('aiQuotaDecision'),
  });

  scheduleAuditEvent(c, {
    domain: 'ai',
    action: 'ai.report.generate',
    result: 'success',
    severity: 'high',
    targetType: 'ai_report',
    targetId: c.get('traceId') || 'global_report',
    summary: 'Generated AI global business report',
    metadata: {
      htmlLength: html.length,
    },
  });

  // 严格通过 c.json 响应，保留 X-Trace-Id / X-Request-Id / X-AI-RateLimit-* 标准头
  return c.json({
    success: true,
    message: 'Success',
    data: { html },
  });
});

/**
 * POST /stream - AI 流式聊天 (SSE)
 */
app.post('/stream', requireAnyPermission(AI_BASE_PERMISSIONS), aiRateLimitMiddleware, async (c) => {
  const { env } = c;
  const bodyResult = await resolveRequestBody(c);
  if (!bodyResult.ok) {
    return c.json({ success: false, error: bodyResult.error, code: 'BAD_REQUEST' }, 400);
  }
  const validated = validateAndNormalizeChatBody(bodyResult.body, AIStreamRequestSchema);
  if (!validated.ok) {
    return c.json({ success: false, error: validated.error, code: 'BAD_REQUEST' }, 400);
  }
  const body = validated.data;

  const configService = resolveRequestConfigService(c);
  const runtimeEnv = await configService.resolveRuntimeEnv();

  const aiService = createAIService(env.DB);

  return streamSSE(c, async (stream) => {
    const streamAbortController = new AbortController();
    const rawSignal = c.req.raw?.signal || null;
    let onRawAbort = null;

    if (rawSignal) {
      if (rawSignal.aborted) {
        streamAbortController.abort(rawSignal.reason || 'client_disconnect');
      } else if (typeof rawSignal.addEventListener === 'function') {
        onRawAbort = () => streamAbortController.abort(rawSignal.reason || 'client_disconnect');
        rawSignal.addEventListener('abort', onRawAbort, { once: true });
      }
    }

    if (typeof stream.onAbort === 'function') {
      stream.onAbort(() => {
        if (!streamAbortController.signal.aborted) {
          streamAbortController.abort('client_disconnect');
        }
      });
    }

    try {
      const result = await aiService.handleStream({
        body,
        runtimeEnv,
        user: c.get('user'),
        c,
        quotaDecision: c.get('aiQuotaDecision'),
        signal: streamAbortController.signal,
        emit: async (event) => {
          await stream.writeSSE({ event: event.type, data: JSON.stringify(event.data || {}) });
        },
      });

      if (result.blocked) {
        await stream.writeSSE({
          event: 'error',
          data: JSON.stringify({
            code: 'AI_INPUT_BLOCKED',
            type: 'input_error',
            message: result.error,
          }),
        });
      }
    } catch (err) {
      if (err?.name === 'AbortError' || err?.code === 'AI_REQUEST_ABORTED') {
        return;
      }
      aiLogger.error('[AI Hono Stream]', {
        event: 'stream_route_error',
        code: err?.code || null,
        status: err?.status || err?.statusCode || null,
        error: err,
      });
      try {
        await stream.writeSSE({
          event: 'error',
          data: JSON.stringify(buildSafeStreamErrorPayload(err)),
        });
      } catch {
        // 客户端流已关闭时安全忽略二次写入错误
      }
    } finally {
      if (onRawAbort && rawSignal && typeof rawSignal.removeEventListener === 'function') {
        rawSignal.removeEventListener('abort', onRawAbort);
      }
    }
  });
});

export default app;
