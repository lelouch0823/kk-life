/**
 * AI 请求准备器
 * 封装请求上下文创建、telemetry writer 初始化、输入验证等逻辑
 * @module services/ai-request-preparer
 */

import { SYSTEM_PROMPT } from '../utils/ai-utils.js';
import { prepareConversationRequest } from '../ai/conversation-service.js';
import { createAIRequestContext } from '../ai/request-context.js';
import { createAITelemetryWriter } from '../ai/telemetry-writer.js';
import { validateAIRequest } from '../ai/input-validator.js';
import { parseBooleanFlag } from '../ai/config-schema.js';

/**
 * 准备 AI 请求上下文
 * @param {Object} params
 * @param {Object} params.body - 请求体
 * @param {Object} params.runtimeEnv - 运行时环境
 * @param {Object} params.user - 当前用户
 * @param {Object} params.c - Hono 上下文
 * @param {string} params.routeType - 路由类型 ('chat' | 'stream')
 * @param {D1Database} params.db - 数据库实例
 * @returns {Promise<Object>} 请求上下文对象
 */
export async function prepareAIRequest({ body, runtimeEnv, user, c, routeType, db }) {
  const safeBody = body && typeof body === 'object' ? body : {};
  const rawHistory = safeBody.messages;
  const clientContext =
    safeBody.context && typeof safeBody.context === 'object' && !Array.isArray(safeBody.context)
      ? safeBody.context
      : {};
  const actionSessionId =
    String(
      safeBody.actionSessionId ||
        safeBody.sessionId ||
        clientContext.actionSessionId ||
        clientContext.sessionId ||
        ''
    ).trim() || null;

  const requestContext = createAIRequestContext({
    userId: user?.id || null,
    routeType,
    signal: c?.req?.raw?.signal,
  });
  // 统一复用 requestContext.requestId，确保 ai_request_traces 与 ai_request_spans 100% 关联
  const requestId = requestContext.requestId;
  const telemetryWriter = createAITelemetryWriter({ db });
  const envWithSignal = { ...runtimeEnv, AI_REQUEST_SIGNAL: requestContext.signal };
  const todayDate = new Date().toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const prepared = await prepareConversationRequest({
    history: rawHistory,
    runtimeEnv: envWithSignal,
    channel: routeType,
    basePrompt: SYSTEM_PROMPT(todayDate, clientContext),
  });
  const { visionFirst, latestUserText, messages, telemetry, history } = prepared;
  const safetyCheck = validateAIRequest({
    history: rawHistory,
    limits: {
      maxInputLength: Number(runtimeEnv.AI_MAX_INPUT_LENGTH || 10000),
      maxImageCount: 4,
      maxImageUrlLength: Number(runtimeEnv.AI_MAX_IMAGE_SIZE || 5000000),
      enablePromptInjectionCheck: parseBooleanFlag(
        runtimeEnv.AI_ENABLE_PROMPT_INJECTION_CHECK,
        true
      ),
    },
    userSignals: telemetry.userSignals,
  });
  return {
    history,
    clientContext,
    actionSessionId,
    requestContext,
    telemetryWriter,
    envWithSignal,
    visionFirst,
    latestUserText,
    messages,
    inputSummary: telemetry.inputSummary,
    userSignals: telemetry.userSignals,
    requestId,
    safetyCheck,
  };
}
