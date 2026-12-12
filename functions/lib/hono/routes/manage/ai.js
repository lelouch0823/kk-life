/**
 * AI 路由层
 * 仅负责参数验证、中间件编排、响应格式化
 * 业务逻辑已下沉到 Service 层：
 * - AIService: /chat 和 /stream 核心流程
 * - AIReportService: /report 数据聚合
 * - AIConfigService: 配置解析逻辑
 */

import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { success } from '../../../../api/utils/response.js';
import { MSG } from '../../../../api/utils/messages.js';
import { requirePermission } from '../../middleware/auth.js';
import { ForbiddenError } from '../../errors.js';
import { getRequestDataScope } from './orders/authz-helpers.js';
import { aiRateLimitMiddleware } from '../../middleware/ai-rate-limit.js';
import { createAIService } from '../../../../services/AIService.js';
import { createAIReportService } from '../../../../services/AIReportService.js';
import { createAIConfigService } from '../../../../services/AIConfigService.js';
import { serializeLogSafe } from '../../../../ai/log-safe-serializer.js';

function buildSafeStreamErrorPayload(err) {
  if (err?.code === 'AI_CONFIG_MISSING') {
    return {
      code: 'AI_CONFIG_MISSING',
      type: 'model_error',
      message: MSG.AI.CONFIG_MISSING,
    };
  }
  if (err?.code === 'AI_REDIRECT_BLOCKED' || err?.statusCode === 400 || err?.name === 'BadRequestError') {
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
  if (err instanceof TypeError || /fetch failed|network|timeout/i.test(String(err?.message || ''))) {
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
app.use('*', requirePermission('stats:read'));
app.use('*', aiRateLimitMiddleware);

/**
 * POST /chat - AI 聊天 (非流式)
 */
app.post('/chat', async (c) => {
  const { env } = c;
  const body = c.get('aiRequestBody') || (await c.req.json());

  const configService = createAIConfigService(env.DB, env);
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

  return success({ message: result.message });
});

/**
 * POST /report - AI 报告生成
 */
app.post('/report', async (c) => {
  const { env } = c;
  const scope = getRequestDataScope(c);
  if (scope.mode !== 'global' || !scope.canViewCost) {
    throw new ForbiddenError('经营分析报告包含全网营收与毛利数据，仅总部管理人员可生成');
  }

  const configService = createAIConfigService(env.DB, env);
  const runtimeEnv = await configService.resolveRuntimeEnv();

  const reportService = createAIReportService(env.DB);
  const html = await reportService.generateReport(runtimeEnv, {
    user: c.get('user'),
    c,
    quotaDecision: c.get('aiQuotaDecision'),
  });

  return success({ html });
});

/**
 * POST /stream - AI 流式聊天 (SSE)
 */
app.post('/stream', async (c) => {
  const { env } = c;
  const body = c.get('aiRequestBody') || (await c.req.json());

  const configService = createAIConfigService(env.DB, env);
  const runtimeEnv = await configService.resolveRuntimeEnv();

  const aiService = createAIService(env.DB);

  return streamSSE(c, async (stream) => {
    try {
      const result = await aiService.handleStream({
        body,
        runtimeEnv,
        user: c.get('user'),
        c,
        quotaDecision: c.get('aiQuotaDecision'),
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
      console.error(
        '[AI Hono Stream] Error:',
        serializeLogSafe({ payload: err, maxLength: 600 }).serialized
      );
      await stream.writeSSE({
        event: 'error',
        data: JSON.stringify(buildSafeStreamErrorPayload(err)),
      });
    }
  });
});

export default app;
