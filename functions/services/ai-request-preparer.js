/**
 * AI 请求准备器
 * 封装请求上下文创建、动态写权限提示词装配、telemetry writer 初始化、输入验证等逻辑
 * @module services/ai-request-preparer
 */

import { SYSTEM_PROMPT } from '../utils/ai-utils.js';
import { AI_TOOLS } from '../ai/tools/registry.js';
import { filterAIToolsForUser } from '../utils/ai-tool-executor.js';
import {
  prepareConversationRequest,
  hasImageInLatestUserTurn,
} from '../ai/conversation-service.js';
import { inferModelSupportsVisionTools } from '../ai/model-policy.js';
import { createAIRequestContext } from '../ai/request-context.js';
import { createAITelemetryWriter } from '../ai/telemetry-writer.js';
import { validateAIRequest } from '../ai/input-validator.js';
import { parseBooleanFlag, parseNumberValue } from '../ai/config-schema.js';
import { getActionAdapter } from '../ai/action-registry.js';
import { resolveActionScope } from '../lib/hono/_shared/data-scope.js';
import { evaluateActionPermission } from '../lib/authz/index.js';
import { AI_MAX_MESSAGES } from '../lib/hono/schemas/ai.js';

const ACTION_ENTITY_TYPES = ['customer', 'order', 'product', 'purchase_order', 'salesperson'];

async function resolveAllowedActionsForUser(user) {
  if (!user || typeof user !== 'object') return [];
  const checks = await Promise.all(
    ACTION_ENTITY_TYPES.map(async (entityType) => {
      try {
        const adapter = getActionAdapter(entityType);
        if (!adapter?.requiredPermission) return null;
        const scope = resolveActionScope(user, adapter.requiredPermission);
        if (!scope || scope.mode === 'none') return null;
        const resource =
          adapter.actionType === 'create_salesperson' ? { target_roles: ['sales'] } : {};
        const ok = await evaluateActionPermission({
          user,
          permission: adapter.requiredPermission,
          resource,
        });
        return ok ? entityType : null;
      } catch {
        return null;
      }
    })
  );
  return checks.filter(Boolean);
}

/**
 * 准备 AI 请求上下文
 * @param {Object} params
 * @param {Object} params.body - 请求体
 * @param {Object} params.runtimeEnv - 运行时环境
 * @param {Object} params.user - 当前用户
 * @param {Object} params.c - Hono 上下文
 * @param {string} params.routeType - 路由类型 ('chat' | 'stream')
 * @param {D1Database} params.db - 数据库实例
 * @param {AbortSignal} [params.signal] - 可选外部中断信号（如 SSE onAbort）
 * @returns {Promise<Object>} 请求上下文对象
 */
export async function prepareAIRequest({
  body,
  runtimeEnv,
  user,
  c,
  routeType,
  db,
  signal = null,
}) {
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
    traceId: c?.get?.('traceId') || undefined,
    signal: signal || c?.req?.raw?.signal,
  });
  // 统一复用 requestContext.requestId，确保 ai_request_traces 与 ai_request_spans 100% 关联
  const requestId = requestContext.requestId;
  const telemetryEnabled =
    parseBooleanFlag(runtimeEnv?.AI_TELEMETRY_ENABLED, true) &&
    parseBooleanFlag(runtimeEnv?.AI_ROLLOUT_OBSERVABILITY_V2_ENABLED, true);
  const telemetryWriter = createAITelemetryWriter({
    db,
    enabled: telemetryEnabled,
    sampleRate: parseNumberValue(runtimeEnv?.AI_TELEMETRY_SAMPLE_RATE, 1),
    includeTokenUsage: parseBooleanFlag(runtimeEnv?.AI_TELEMETRY_INCLUDE_TOKEN_USAGE, true),
  });
  const envWithSignal = { ...runtimeEnv, AI_REQUEST_SIGNAL: requestContext.signal };
  const todayDate = new Date().toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const resolveAvailableTools = async () => {
    try {
      if (typeof filterAIToolsForUser !== 'function') return AI_TOOLS;
      const list = await filterAIToolsForUser(AI_TOOLS, user);
      return Array.isArray(list) ? list : [];
    } catch {
      // Fail-Closed：工具权限解析异常时不暴露任何工具
      return [];
    }
  };
  const [allowedActions, availableTools] = await Promise.all([
    resolveAllowedActionsForUser(user),
    resolveAvailableTools(),
  ]);
  const allowedToolNames = availableTools.map((tool) => tool?.function?.name).filter(Boolean);
  const primaryModel =
    String(envWithSignal.AI_MODELS || '')
      .split(/[,，\s]+/)
      .map((item) => item.trim())
      .filter(Boolean)[0] || '';
  const visionToolsEnabled =
    hasImageInLatestUserTurn(Array.isArray(rawHistory) ? rawHistory : []) &&
    inferModelSupportsVisionTools(primaryModel) &&
    allowedToolNames.length > 0;
  const prepared = await prepareConversationRequest({
    history: rawHistory,
    runtimeEnv: envWithSignal,
    channel: routeType,
    visionToolsEnabled,
    basePrompt: SYSTEM_PROMPT(todayDate, clientContext, { allowedActions, allowedToolNames }),
  });
  const { visionFirst, latestUserText, messages, telemetry, history, imageUrls } = prepared;
  const safetyCheck = validateAIRequest({
    history: rawHistory,
    limits: {
      maxMessages: AI_MAX_MESSAGES,
      maxInputLength: Number(runtimeEnv.AI_MAX_INPUT_LENGTH || 10000),
      maxImageCount: 4,
      maxImageUrlLength: Number(runtimeEnv.AI_MAX_IMAGE_SIZE || 5000000),
      enablePromptInjectionCheck: parseBooleanFlag(
        runtimeEnv.AI_ENABLE_PROMPT_INJECTION_CHECK,
        true
      ),
      safetyEnforcementEnabled: parseBooleanFlag(
        runtimeEnv.AI_ROLLOUT_SAFETY_ENFORCEMENT_ENABLED,
        true
      ),
    },
    userSignals: telemetry.userSignals,
  });
  return {
    history,
    clientContext,
    availableTools,
    actionSessionId,
    requestContext,
    telemetryWriter,
    envWithSignal,
    visionFirst,
    visionToolsEnabled,
    imageUrls: Array.isArray(imageUrls) ? imageUrls : [],
    latestUserText,
    messages,
    inputSummary: telemetry.inputSummary,
    userSignals: telemetry.userSignals,
    requestId,
    safetyCheck,
  };
}
