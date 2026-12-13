/**
 * AI Telemetry 辅助函数
 * 从 AIService 中提取的 telemetry 相关工具函数，统一走 aiLogger 与 token-estimator 单一真源
 * @module services/ai-telemetry-helpers
 */

import { parseBooleanFlag } from '../ai/config-schema.js';
import { estimateMessagesTokens } from '../ai/token-estimator.js';
import { aiLogger } from '../ai/logger.js';
import { generateId } from '../api/utils/id.js';

export { parseBooleanFlag, generateId as createRequestId };

/**
 * 解析模型列表用于日志
 * @param {string} [modelsValue='']
 * @returns {string[]}
 */
export function parseModelListForLog(modelsValue = '') {
  return String(modelsValue || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 记录模型使用 telemetry（强制经 aiLogger 脱敏与换行过滤）
 * @param {string} channel - 通道名称
 * @param {Object} options - 选项
 */
export function logModelUsageTelemetry(
  channel,
  {
    runtimeEnv = {},
    selectedModel = '',
    switched = false,
    visionFirst = false,
    toolsEnabled = true,
    phase = 'initial',
  } = {}
) {
  const configuredModels = parseModelListForLog(runtimeEnv.AI_MODELS || runtimeEnv.AI_MODEL || '');
  aiLogger.info(`[AI ${channel}][ModelUsed]`, {
    phase,
    selectedModel: selectedModel || null,
    switched: Boolean(switched),
    configuredPrimary: configuredModels[0] || null,
    configuredCount: configuredModels.length,
    dynamicFallbackEnabled: parseBooleanFlag(runtimeEnv.AI_DYNAMIC_FALLBACK_ENABLED, false),
    visionFirst: Boolean(visionFirst),
    toolsEnabled: Boolean(toolsEnabled),
  });
}

/**
 * 记录注入检测 telemetry（强制经 aiLogger 脱敏）
 * @param {string} channel - 通道名称
 * @param {Array} entries - 检测到的注入信号
 */
export function logInjectionTelemetry(channel, entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) return;
  aiLogger.warn('[AI PromptInjection][Detected]', {
    channel,
    count: entries.length,
    entries: entries.slice(0, 6),
  });
}

/**
 * 估算多模态对话历史 token 使用量（复用 token-estimator 单一真源，图片固定权重计费，不再序列化 Base64）
 *
 * @param {Array} [history=[]]
 * @returns {number}
 */
export function estimateUsageTokens(history = []) {
  return estimateMessagesTokens(history);
}
