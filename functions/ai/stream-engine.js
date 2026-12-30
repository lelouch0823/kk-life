import { MSG } from '../api/utils/messages.js';
import { AI_TOOLS } from '../api/utils/ai-prompts.js';
import { parseJsonObject } from '../api/utils/json.js';
import { callAIStream as defaultCallAIStream } from './provider-client.js';
import { parseSSEChunk as defaultParseSSEChunk, consumeSSEStream } from './sse-parser.js';
import { ContentGate as DefaultContentGate } from './content-gate.js';
import { throwIfAborted } from './request-context.js';
import {
  runToolOrchestration,
  DEFAULT_TOOL_CONCURRENCY,
  DEFAULT_TOOL_TIMEOUT_MS,
} from './tool-orchestrator.js';
import { aiLogger } from './logger.js';

function getAbortReason(requestContext) {
  return requestContext?.getAbortReason?.() || requestContext?.signal?.reason || 'aborted';
}

function normalizePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return parsed;
}

/**
 * 读取上游 SSE 流并实时推送安全文本与原生结构化 tool_calls：
 * - 严格基于 consumeSSEStream RAII 保障：任何非 Abort 异常（如 emit 抛错）同样强制取消上游 reader；
 * - 彻底废除纯文本伪工具标签（<tools ...> / [TOOL_CALL]）自动解析执行，消除间接提示词注入执行面。
 */
async function processStreamToEvents(
  aiStream,
  {
    emit,
    parseSSEChunk = defaultParseSSEChunk,
    ContentGate = DefaultContentGate,
    streamOptions = {},
    requestContext = null,
  } = {}
) {
  return consumeSSEStream(aiStream, {
    emit,
    parseSSEChunk,
    ContentGate,
    streamOptions,
    requestContext,
  });
}

export async function runAIStreamEngine({
  initialResult,
  initialMessages,
  runtimeEnv,
  tools = AI_TOOLS,
  callAIStream = defaultCallAIStream,
  parseSSEChunk = defaultParseSSEChunk,
  ContentGate = DefaultContentGate,
  emit = async () => {},
  executeTool,
  maxToolRounds = 3,
  maxToolsPerRound = 8,
  streamOptions = {},
  requestContext = null,
} = {}) {
  const safeTools = Array.isArray(tools) ? tools : [];
  const allowTools = safeTools.length > 0;
  const messages = Array.isArray(initialMessages) ? [...initialMessages] : [];

  const resolvedStreamOptions = {
    ...streamOptions,
    lookahead: streamOptions.lookahead ?? normalizePositiveInt(runtimeEnv?.AI_STREAM_LOOKAHEAD, 80),
    suspectWindow:
      streamOptions.suspectWindow ??
      normalizePositiveInt(
        runtimeEnv?.AI_STREAM_SUSPECT_WINDOW,
        streamOptions.strictMode ? 260 : 220
      ),
  };

  const initialStreamResult =
    initialResult ||
    (await callAIStream(messages, safeTools, runtimeEnv, {
      requestContext,
    }));

  if (initialStreamResult?.switched) {
    await emit({
      type: 'model_switch',
      data: { model: initialStreamResult.model, reason: 'rate_limit' },
    });
  }

  const initialParsed = await processStreamToEvents(initialStreamResult.body, {
    emit,
    parseSSEChunk,
    ContentGate,
    streamOptions: resolvedStreamOptions,
    requestContext,
  });

  let pendingCalls = allowTools ? initialParsed.toolCalls : [];
  let currentContent = initialParsed.fullContent;
  let round = 0;
  let executedTools = 0;
  const executedToolNameSet = new Set();
  const proposalEvents = [];

  while (allowTools && pendingCalls.length > 0 && round < maxToolRounds) {
    throwIfAborted(requestContext?.signal, () => getAbortReason(requestContext));
    round += 1;
    const roundCalls = pendingCalls.filter((tc) => tc?.name).slice(0, maxToolsPerRound);

    if (roundCalls.length === 0) break;

    messages.push({
      role: 'assistant',
      content: currentContent || null,
      tool_calls: roundCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
      })),
    });

    for (const tc of roundCalls) {
      throwIfAborted(requestContext?.signal, () => getAbortReason(requestContext));
      await emit({ type: 'tool_call', data: { name: tc.name, status: 'started' } });
    }

    const orchestrated = await runToolOrchestration({
      toolCalls: roundCalls.map((tc) => {
        let args = {};
        try {
          args = parseJsonObject(tc.arguments, {});
        } catch (_parseErr) {
          aiLogger.warn('[AI Stream]', {
            event: 'tool_args_parse_failed',
            name: tc.name,
          });
        }
        return {
          id: tc.id,
          name: tc.name,
          arguments: args,
        };
      }),
      executeTool: async (name, args) => executeTool(name, args),
      concurrency: normalizePositiveInt(
        runtimeEnv?.AI_TOOL_CONCURRENCY,
        Math.min(DEFAULT_TOOL_CONCURRENCY, roundCalls.length || 1)
      ),
      timeoutMs: normalizePositiveInt(runtimeEnv?.AI_TOOL_TIMEOUT_MS, DEFAULT_TOOL_TIMEOUT_MS),
      requestContext,
    });

    for (const result of orchestrated.results) {
      if (!result) continue;

      if (result.status === 'success') {
        await emit({
          type: 'tool_result',
          data: { name: result.name, status: 'success', summary: MSG.AI.TOOLS.RESULT_READY },
        });
        const output = result.output;
        const isProposalOutput =
          output &&
          typeof output === 'object' &&
          output.__aiActionProposal === true &&
          (output.kind === 'action_preview' || output.kind === 'slot_request');
        let toolMessageContent = JSON.stringify(output);
        if (isProposalOutput) {
          const eventPayload = output.payload || {};
          proposalEvents.push({ type: output.kind, data: eventPayload });
          await emit({ type: output.kind, data: eventPayload });
          toolMessageContent = JSON.stringify({
            kind: output.kind,
            sessionId: eventPayload.sessionId || null,
            missingSlots: eventPayload.missingSlots || undefined,
            summary: eventPayload.summary || undefined,
            message: output.message,
          });
        }
        messages.push({
          role: 'tool',
          tool_call_id: result.toolCallId,
          content: toolMessageContent,
        });
        executedTools += 1;
        if (result.name) executedToolNameSet.add(result.name);
        continue;
      }

      if (result.status === 'aborted' || result.status === 'skipped') {
        continue;
      }

      if (result.status === 'timeout') {
        aiLogger.warn('[AI Stream]', {
          event: 'tool_timeout',
          name: result.name,
          error: result.error,
        });
        const safeTimeoutMessage = '工具调用超时，请稍后重试';
        await emit({
          type: 'tool_timeout',
          data: {
            name: result.name,
            status: 'timeout',
            code: 'TOOL_TIMEOUT',
            error: safeTimeoutMessage,
          },
        });
        messages.push({
          role: 'tool',
          tool_call_id: result.toolCallId,
          content: JSON.stringify({
            error: true,
            status: 'timeout',
            code: 'TOOL_TIMEOUT',
            message: safeTimeoutMessage,
          }),
        });
        continue;
      }

      if (result.status === 'failure') {
        aiLogger.warn('[AI Stream]', {
          event: 'tool_failure',
          name: result.name,
          error: result.error,
        });
        const safeFailureMessage = '工具执行失败，请稍后重试';
        await emit({
          type: 'tool_failure',
          data: {
            name: result.name,
            status: 'failure',
            code: 'TOOL_FAILURE',
            error: safeFailureMessage,
          },
        });
        messages.push({
          role: 'tool',
          tool_call_id: result.toolCallId,
          content: JSON.stringify({
            error: true,
            status: 'failure',
            code: 'TOOL_FAILURE',
            message: safeFailureMessage,
          }),
        });
      }
    }

    currentContent = null;
    throwIfAborted(requestContext?.signal, () => getAbortReason(requestContext));

    // 末轮已达 maxToolRounds 时向模型显式传空工具列表，收敛至自然语言答复而非继续生成无效 tool_calls
    const nextTools = round < maxToolRounds ? safeTools : [];
    const nextResult = await callAIStream(messages, nextTools, runtimeEnv, {
      requestContext,
    });
    if (nextResult?.switched) {
      await emit({
        type: 'model_switch',
        data: { model: nextResult.model, reason: 'rate_limit' },
      });
    }

    const parsed = await processStreamToEvents(nextResult.body, {
      emit,
      parseSSEChunk,
      ContentGate,
      streamOptions: resolvedStreamOptions,
      requestContext,
    });
    pendingCalls = parsed.toolCalls;
    currentContent = parsed.fullContent;
  }

  if (round >= maxToolRounds && pendingCalls.length > 0) {
    await emit({
      type: 'error',
      data: {
        type: 'tool_round_exhausted',
        message: '当前请求过于复杂，建议缩小范围后重试。',
      },
    });
  }

  return {
    initialResult: initialStreamResult,
    initialParsed,
    proposalEvents,
    fullContent: currentContent,
    roundTelemetry: {
      rounds: round,
      executedTools,
      executedToolNames: Array.from(executedToolNameSet),
      lastToolCalls: pendingCalls.length,
    },
  };
}
