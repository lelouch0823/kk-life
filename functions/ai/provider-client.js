/**
 * AI 上游提供方客户端（单向分层，无循环依赖）
 *
 * 收口 `callAI`、`callAIStream` 与 `callAIAuto`，统一经由：
 * - `assertSafeExternalUrl` + `buildSafeExternalFetchOptions`（SSRF + manual redirect + timeout）
 * - `executeAIRequest`（冻结模型降级计划 + 退避重试 + 未消费流取消）
 * - `consumeSSEStream`（RAII 流读取，异常路径 100% cancel 上游连接）
 *
 * @module ai/provider-client
 */
import { parseNumberValue } from './config-schema.js';
import { inferModelSupportsVisionTools } from './model-policy.js';
import { executeAIRequest, getRateLimitStatus } from './request-executor.js';
import { createStructuredAbortError } from './request-context.js';
import { consumeSSEStream, parseSSEChunk } from './sse-parser.js';
import { aiLogger } from './logger.js';
import {
  assertSafeExternalUrl,
  buildSafeExternalFetchOptions,
} from '../lib/hono/_shared/url-security.js';

export { getRateLimitStatus, parseSSEChunk };

function messagesContainImage(messages = []) {
  if (!Array.isArray(messages)) return false;
  return messages.some((msg) => {
    const content = msg?.content;
    if (Array.isArray(content)) {
      return content.some(
        (part) =>
          part?.type === 'image_url' ||
          part?.type === 'input_image' ||
          (part?.type === 'image' && Boolean(part?.source || part?.image_url || part?.data))
      );
    }
    if (content && typeof content === 'object') {
      return content.type === 'image_url' || content.type === 'input_image';
    }
    return false;
  });
}

/**
 * 出站前按当前实际命中的模型动态裁剪工具：
 * 多模态对话若因熔断冷却或 429/5xx 故障切换到非 vision+tools 白名单备模，自动剥离 tools/tool_choice，
 * 避免向上游不支持工具调用的多模态模型发送 tools 导致 400 失败。
 */
function resolveToolsForTargetModel(model, safeTools, messages) {
  if (!Array.isArray(safeTools) || safeTools.length === 0) return [];
  if (!messagesContainImage(messages)) return safeTools;
  return inferModelSupportsVisionTools(model) ? safeTools : [];
}

const DEFAULT_AI_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_AI_STREAM_TIMEOUT_MS = 60000;

function createCombinedFetchSignal(signal, timeoutMs) {
  const timeoutSignal =
    typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : null;
  if (signal && timeoutSignal && typeof AbortSignal?.any === 'function') {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return signal || timeoutSignal || undefined;
}

function buildAICompletionFetchOptions({ apiUrl, apiKey, payload, signal, timeoutMs }) {
  const targetUrl = `${apiUrl}/chat/completions`;
  assertSafeExternalUrl(targetUrl);
  const combinedSignal = createCombinedFetchSignal(signal, timeoutMs);
  return {
    targetUrl,
    fetchOptions: buildSafeExternalFetchOptions({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: combinedSignal,
      timeoutMs,
    }),
  };
}

function resolveCallOptions(optionsOrModelIndex, env) {
  if (typeof optionsOrModelIndex === 'number') {
    return {
      modelIndex: optionsOrModelIndex,
      signal: env?.AI_REQUEST_SIGNAL,
    };
  }
  const opts =
    optionsOrModelIndex && typeof optionsOrModelIndex === 'object' ? optionsOrModelIndex : {};
  return {
    modelIndex: Number.isFinite(Number(opts.modelIndex)) ? Number(opts.modelIndex) : 0,
    signal: opts.requestContext?.signal || opts.signal || env?.AI_REQUEST_SIGNAL,
  };
}

async function runExecutor(env, optionsOrModelIndex, requestFn) {
  const { modelIndex, signal } = resolveCallOptions(optionsOrModelIndex, env);
  return executeAIRequest({
    env,
    modelIndex,
    signal,
    requestFn,
  });
}

/**
 * 调用外部 AI API (非流式) - 支持模型切换与重试
 * @param {Array} messages
 * @param {Array} tools
 * @param {Object} env
 * @param {number|{ modelIndex?: number, requestContext?: Object, signal?: AbortSignal }} [optionsOrModelIndex=0]
 */
export async function callAI(messages, tools, env, optionsOrModelIndex = 0) {
  const timeoutMs = Math.max(
    1000,
    parseNumberValue(env?.AI_REQUEST_TIMEOUT_MS, DEFAULT_AI_REQUEST_TIMEOUT_MS)
  );
  const safeTools = Array.isArray(tools) ? tools : [];
  const result = await runExecutor(
    env,
    optionsOrModelIndex,
    async ({ model, apiKey, apiUrl, signal }) => {
      const targetTools = resolveToolsForTargetModel(model, safeTools, messages);
      const { targetUrl, fetchOptions } = buildAICompletionFetchOptions({
        apiUrl,
        apiKey,
        payload: {
          model,
          messages,
          tools: targetTools.length > 0 ? targetTools : undefined,
          tool_choice: targetTools.length > 0 ? 'auto' : undefined,
          // MiniMax M2.1 思考模型支持：分离推理内容
          reasoning_split: true,
        },
        signal,
        timeoutMs,
      });
      return fetch(targetUrl, fetchOptions);
    }
  );

  const data = await result.response.json();

  // 过滤思考模型的推理内容（reasoning_details），只保留最终输出
  if (data?.choices?.[0]?.message) {
    delete data.choices[0].message.reasoning_details;
  }

  return {
    ...data,
    _meta: {
      model: result.model,
      switched: result.switched,
      rateLimit: result.rateLimit,
      retryCount: result.retryCount || 0,
    },
  };
}

/**
 * 调用外部 AI API (流式) - 支持模型切换与重试
 * @param {Array} messages
 * @param {Array} tools
 * @param {Object} env
 * @param {number|{ modelIndex?: number, requestContext?: Object, signal?: AbortSignal }} [optionsOrModelIndex=0]
 */
export async function callAIStream(messages, tools, env, optionsOrModelIndex = 0) {
  const timeoutMs = Math.max(
    1000,
    parseNumberValue(env?.AI_STREAM_TIMEOUT_MS, DEFAULT_AI_STREAM_TIMEOUT_MS)
  );
  const safeTools = Array.isArray(tools) ? tools : [];
  const result = await runExecutor(
    env,
    optionsOrModelIndex,
    async ({ model, apiKey, apiUrl, signal }) => {
      const targetTools = resolveToolsForTargetModel(model, safeTools, messages);
      const { targetUrl, fetchOptions } = buildAICompletionFetchOptions({
        apiUrl,
        apiKey,
        payload: {
          model,
          messages,
          tools: targetTools.length > 0 ? targetTools : undefined,
          tool_choice: targetTools.length > 0 ? 'auto' : undefined,
          stream: true,
          // MiniMax M2.1 思考模型支持：分离推理内容
          reasoning_split: true,
        },
        signal,
        timeoutMs,
      });
      return fetch(targetUrl, fetchOptions);
    }
  );

  return {
    body: result.response.body,
    model: result.model,
    switched: result.switched,
    rateLimit: result.rateLimit,
    retryCount: result.retryCount || 0,
  };
}

/**
 * 智能 AI 调用 - 自动处理流式/非流式切换（复用统一 RAII consumeSSEStream）
 */
export async function callAIAuto({
  messages,
  tools = [],
  env,
  preferStream = true,
  requestContext = null,
  signal: explicitSignal = null,
  _accumulate = true,
}) {
  const signal = requestContext?.signal || explicitSignal || env?.AI_REQUEST_SIGNAL;

  const tryStream = async () => {
    const result = await callAIStream(messages, tools, env, { requestContext, signal });
    const parsed = await consumeSSEStream(result.body, {
      requestContext,
      signal,
      parseSSEChunk,
    });
    return {
      content: parsed.fullContent,
      toolCalls: parsed.toolCalls,
      model: result.model,
    };
  };

  const tryNonStream = async () => {
    const result = await callAI(messages, tools, env, { requestContext, signal });
    const choice = result?.choices?.[0];
    return {
      content: choice?.message?.content || '',
      toolCalls: choice?.message?.tool_calls || [],
      model: result._meta?.model,
    };
  };

  const primaryFn = preferStream ? tryStream : tryNonStream;
  const fallbackFn = preferStream ? tryNonStream : tryStream;

  try {
    return await primaryFn();
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'AI_REQUEST_ABORTED') {
      throw err;
    }

    if (
      err?.status === 400 ||
      err?.message?.includes('400') ||
      err?.message?.includes('invalid_parameter')
    ) {
      if (signal?.aborted) {
        throw createStructuredAbortError(signal.reason || 'aborted');
      }
      aiLogger.warn('[AI Auto][FallbackMode]', {
        fromMode: preferStream ? 'stream' : 'non_stream',
        status: err?.status || null,
      });
      try {
        return await fallbackFn();
      } catch (fallbackErr) {
        aiLogger.error('[AI Auto][FallbackFailed]', fallbackErr, { maxLength: 600 });
        throw fallbackErr;
      }
    }
    throw err;
  }
}
