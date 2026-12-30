/**
 * 销售端只读 AI 路由（挂载于 /api/sales/ai）
 * - 外层 sales.js protectedAi 强制：salesOriginGuardMiddleware → salesAuthMiddleware → aiRateLimitMiddleware
 * - 仅暴露 POST /chat 与 POST /stream，不挂载任何写提案或 report 端点
 * - 身份严格取自 c.get('salesperson')（由 salesAuthMiddleware 校验活跃态后设置）
 */
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { AIChatRequestSchema, AIStreamRequestSchema } from '../../schemas/ai.js';
import { assertSafeExternalUrl } from '../../_shared/url-security.js';
import {
  createSalesAIService,
  buildSafeSalesStreamError,
} from '../../../../services/SalesAIService.js';
import { createAIConfigService } from '../../../../services/AIConfigService.js';
import { aiLogger } from '../../../../ai/logger.js';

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

async function resolveValidatedBody(c, schema) {
  const preRead = c.get('aiRequestBody');
  const rawBody = preRead !== undefined ? preRead : await c.req.json().catch(() => null);
  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    return { ok: false, error: parsed.error?.issues?.[0]?.message || 'AI 请求体格式无效' };
  }
  try {
    assertSafeImageUrlsInMessages(parsed.data.messages);
  } catch (err) {
    return { ok: false, error: err?.message || '不安全的图片 URL' };
  }
  return { ok: true, data: parsed.data };
}

function resolveConfigService(c) {
  const existing = c.get('aiConfigService');
  if (existing) return existing;
  const service = createAIConfigService(c.env.DB, c.env);
  c.set('aiConfigService', service);
  return service;
}

const app = new Hono();

app.post('/chat', async (c) => {
  const salesperson = c.get('salesperson');
  if (!salesperson?.id) {
    return c.json({ success: false, error: '未认证的销售员会话' }, 401);
  }
  const validated = await resolveValidatedBody(c, AIChatRequestSchema);
  if (!validated.ok) {
    return c.json({ success: false, error: validated.error, code: 'BAD_REQUEST' }, 400);
  }

  const configService = resolveConfigService(c);
  const runtimeEnv = await configService.resolveRuntimeEnv();
  const service = createSalesAIService(c.env.DB);
  const result = await service.handleChat({
    body: validated.data,
    runtimeEnv,
    salesperson,
    dataScope: c.get('dataScope') || null,
    c,
    quotaDecision: c.get('aiQuotaDecision'),
  });

  if (result?.blocked) {
    return c.json({ success: false, error: result.error, code: 'AI_INPUT_BLOCKED' }, 400);
  }

  return c.json({
    success: true,
    message: 'Success',
    data: { message: result.message },
  });
});

app.post('/stream', async (c) => {
  const salesperson = c.get('salesperson');
  if (!salesperson?.id) {
    return c.json({ success: false, error: '未认证的销售员会话' }, 401);
  }
  const validated = await resolveValidatedBody(c, AIStreamRequestSchema);
  if (!validated.ok) {
    return c.json({ success: false, error: validated.error, code: 'BAD_REQUEST' }, 400);
  }

  const configService = resolveConfigService(c);
  const runtimeEnv = await configService.resolveRuntimeEnv();
  const service = createSalesAIService(c.env.DB);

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
      const result = await service.handleStream({
        body: validated.data,
        runtimeEnv,
        salesperson,
        dataScope: c.get('dataScope') || null,
        c,
        quotaDecision: c.get('aiQuotaDecision'),
        signal: streamAbortController.signal,
        emit: async (event) => {
          await stream.writeSSE({
            event: event.type,
            data: JSON.stringify(event.data || {}),
          });
        },
      });

      if (result?.blocked) {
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
      aiLogger.warn('[SalesAI Hono Stream]', {
        event: 'stream_route_error',
        code: err?.code || null,
        message: err?.message || String(err),
      });
      try {
        await stream.writeSSE({
          event: 'error',
          data: JSON.stringify(buildSafeSalesStreamError(err)),
        });
      } catch {
        // 流已关闭时忽略二次写入异常
      }
    } finally {
      if (onRawAbort && rawSignal && typeof rawSignal.removeEventListener === 'function') {
        rawSignal.removeEventListener('abort', onRawAbort);
      }
    }
  });
});

export default app;
