/**
 * AI 工具编排服务适配层
 * 统一复用 functions/ai/tool-orchestrator.js，使 /chat 与 /stream 具备完全一致的并发度、超时、中断与安全隔离能力。
 * @module services/ai-tool-orchestrator
 */

import { parseJsonObject } from '../api/utils/json.js';
import { executeAITool } from '../utils/ai-tool-executor.js';
import { detectInjectionSignals } from '../ai/conversation-service.js';
import {
  runToolOrchestration,
  DEFAULT_TOOL_CONCURRENCY,
  DEFAULT_TOOL_TIMEOUT_MS,
} from '../ai/tool-orchestrator.js';
import { aiLogger } from '../ai/logger.js';
import { logInjectionTelemetry } from './ai-telemetry-helpers.js';

function normalizePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return parsed;
}

/**
 * 执行工具调用循环（chat 模式，统一走 runToolOrchestration）
 * @param {Array} messages - 对话消息数组（会被原地追加 tool 消息）
 * @param {Array} toolCalls - 工具调用列表
 * @param {Object} repos - 仓库与鉴权上下文集合
 * @param {Object} [options={}]
 * @returns {Promise<{ executedToolNames: string[], results: Array }>}
 */
export async function executeToolCalls(messages, toolCalls, repos, options = {}) {
  const safeCalls = (Array.isArray(toolCalls) ? toolCalls : [])
    .filter((tc) => tc?.function?.name)
    .map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: parseJsonObject(tc.function.arguments, {}),
    }));

  if (safeCalls.length === 0) {
    return { executedToolNames: [], results: [] };
  }

  const concurrency = normalizePositiveInt(
    options.concurrency ?? options.runtimeEnv?.AI_TOOL_CONCURRENCY,
    DEFAULT_TOOL_CONCURRENCY
  );
  const timeoutMs = normalizePositiveInt(
    options.timeoutMs ?? options.runtimeEnv?.AI_TOOL_TIMEOUT_MS,
    DEFAULT_TOOL_TIMEOUT_MS
  );

  const orchestrated = await runToolOrchestration({
    toolCalls: safeCalls,
    executeTool: async (name, args) => executeAITool(name, args, repos),
    concurrency,
    timeoutMs,
    requestContext: options.requestContext || null,
  });

  for (const result of orchestrated.results) {
    if (!result) continue;

    if (result.status === 'success') {
      logInjectionTelemetry(
        `chat.tool_result.${result.name}`,
        detectInjectionSignals(JSON.stringify(result.output))
      );
      const output = result.output;
      const isProposalOutput =
        output &&
        typeof output === 'object' &&
        output.__aiActionProposal === true &&
        (output.kind === 'action_preview' || output.kind === 'slot_request');
      let toolMessageContent = JSON.stringify(output);
      if (isProposalOutput) {
        // 与非流式/流式引擎对齐：仅回传精简提案回执，内部控制标记与冗余信封不喂给模型
        const eventPayload = output.payload || {};
        toolMessageContent = JSON.stringify({
          kind: output.kind,
          sessionId: eventPayload.sessionId || null,
          missingSlots: eventPayload.missingSlots || undefined,
          summary: eventPayload.summary || undefined,
          message: output.message,
        });
      }
      messages.push({
        tool_call_id: result.toolCallId,
        role: 'tool',
        name: result.name,
        content: toolMessageContent,
      });
      continue;
    }

    if (result.status === 'aborted' || result.status === 'skipped') {
      continue;
    }

    aiLogger.warn('[AI Chat Tool]', {
      event: result.status === 'timeout' ? 'tool_timeout' : 'tool_failure',
      name: result.name,
      error: result.error,
    });
    messages.push({
      tool_call_id: result.toolCallId,
      role: 'tool',
      name: result.name,
      content: JSON.stringify({
        error: true,
        status: result.status,
        message:
          result.status === 'timeout' ? '工具调用超时，请稍后重试' : '工具执行失败，请稍后重试',
      }),
    });
  }

  return orchestrated;
}

/**
 * 创建流式工具执行器
 * @param {Object} repos - 仓库与鉴权上下文集合
 * @returns {Function} 工具执行函数
 */
export function createStreamToolExecutor(repos) {
  return async (name, args) => {
    const result = await executeAITool(name, args, repos);
    logInjectionTelemetry(
      `stream.tool_result.${name}`,
      detectInjectionSignals(JSON.stringify(result))
    );
    return result;
  };
}
