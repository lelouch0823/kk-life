/**
 * RAII 风格 SSE 解析与消费引擎（stream-engine 与 provider-client 共用单一真源）
 *
 * 运行态保证：
 * - 无论流正常结束、Abort 中止，还是 `emit` / `parseSSEChunk` / `reader.read` 抛出任意非 Abort 异常，
 *   均在 `finally` 保证对未读完的 `reader` 执行 `cancel()` 并 `releaseLock()`，杜绝 Workers 出站连接泄漏。
 * - 仅接受模型原生 `delta.tool_calls`，绝不从正文文本中正则伪造工具调用。
 *
 * @module ai/sse-parser
 */
import { safeJsonParse } from '../api/utils/json.js';
import { createStructuredAbortError, throwIfAborted } from './request-context.js';
import { ContentGate as DefaultContentGate } from './content-gate.js';

function getAbortReason(requestContext, signal) {
  return requestContext?.getAbortReason?.() || signal?.reason || 'aborted';
}

/**
 * 解析 SSE 流中的数据行
 * @param {string} chunk - 原始文本块
 * @returns {Array} 解析后的数据对象数组
 */
export function parseSSEChunk(chunk) {
  const lines = String(chunk || '').split(/\r?\n/);
  const results = [];

  for (const line of lines) {
    if (line.startsWith('data:')) {
      const data = line.slice(5).trim();
      if (!data) continue;
      if (data === '[DONE]') {
        results.push({ done: true });
      } else {
        const parsed = safeJsonParse(data);
        if (parsed) {
          results.push(parsed);
        }
      }
    }
  }

  return results;
}

/**
 * 统一 RAII SSE 流消费器。
 *
 * @param {ReadableStream} aiStream
 * @param {Object} [options]
 * @param {Function} [options.emit] - SSE 事件回调 ({ type, data }) => Promise<void>
 * @param {Function} [options.parseSSEChunk]
 * @param {typeof DefaultContentGate} [options.ContentGate]
 * @param {Object} [options.streamOptions] - { gateEnabled, strictMode, lookahead, suspectWindow }
 * @param {Object|null} [options.requestContext]
 * @param {AbortSignal|null} [options.signal]
 * @returns {Promise<{ fullContent: string, toolCalls: Array, gateStats: Object|null }>}
 */
export async function consumeSSEStream(
  aiStream,
  {
    emit = null,
    parseSSEChunk: parseChunk = parseSSEChunk,
    ContentGate = DefaultContentGate,
    streamOptions = {},
    requestContext = null,
    signal = null,
  } = {}
) {
  const activeSignal = requestContext?.signal || signal || null;
  const reader = aiStream.getReader();
  const decoder = new TextDecoder();
  let fullContent = '';
  const toolCalls = [];
  let buffer = '';
  let completed = false;
  let cancelCalled = false;

  const gateEnabled = Boolean(emit) && streamOptions.gateEnabled !== false;
  const gate = gateEnabled
    ? new ContentGate({
        lookahead: streamOptions.lookahead ?? 80,
        suspectWindow: streamOptions.suspectWindow ?? (streamOptions.strictMode ? 260 : 220),
      })
    : null;

  const cancelReaderOnce = async (reason) => {
    if (cancelCalled || typeof reader?.cancel !== 'function') return;
    cancelCalled = true;
    try {
      await reader.cancel(reason);
    } catch {
      // 忽略已关闭或不可取消流的清理异常
    }
  };

  const consumeSSELine = async (line) => {
    const chunks = parseChunk(`${line}\n`);
    for (const chunk of chunks) {
      if (!chunk || chunk.done) continue;
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;

      if (delta.content) {
        fullContent += delta.content;
        if (emit) {
          if (!gate) {
            await emit({ type: 'text_delta', data: { content: delta.content } });
          } else {
            const { safeText } = gate.push(delta.content);
            if (safeText) {
              await emit({ type: 'text_delta', data: { content: safeText } });
            }
          }
        }
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          if (tc && tc.index !== undefined) {
            if (!toolCalls[tc.index]) {
              toolCalls[tc.index] = { id: '', name: '', arguments: '' };
            }
            if (tc.id) toolCalls[tc.index].id = tc.id;
            if (tc.function?.name) toolCalls[tc.index].name = tc.function.name;
            if (tc.function?.arguments) toolCalls[tc.index].arguments += tc.function.arguments;
          }
        }
      }
    }
  };

  try {
    while (true) {
      try {
        throwIfAborted(activeSignal, () => getAbortReason(requestContext, activeSignal));
        const { done, value } = await reader.read();
        throwIfAborted(activeSignal, () => getAbortReason(requestContext, activeSignal));
        if (done) {
          completed = true;
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n');
        buffer = parts.pop() || '';

        for (const part of parts) {
          await consumeSSELine(part);
        }
      } catch (error) {
        const isAbort =
          Boolean(activeSignal?.aborted) ||
          error?.name === 'AbortError' ||
          error?.code === 'AI_REQUEST_ABORTED';

        if (!isAbort) {
          await cancelReaderOnce('stream_error');
          throw error;
        }

        const reason = getAbortReason(requestContext, activeSignal);
        await cancelReaderOnce(reason);
        if (emit) {
          try {
            await emit({ type: 'cancellation', data: { reason } });
          } catch {
            // 客户端断开时 emit 失败不得掩盖 AbortError
          }
        }
        throw createStructuredAbortError(reason);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const trailingPart of buffer.split('\n')) {
        if (trailingPart.trim()) {
          await consumeSSELine(trailingPart);
        }
      }
    }
  } finally {
    if (!completed) {
      await cancelReaderOnce('stream_unfinished');
    }
    try {
      reader.releaseLock?.();
    } catch {
      // ignore lock release failure
    }
  }

  if (gate && emit) {
    const remaining = gate.flush();
    if (remaining) {
      await emit({ type: 'text_delta', data: { content: remaining } });
    }
  }

  return {
    fullContent,
    toolCalls: toolCalls.filter(Boolean),
    gateStats: gate?.getStats ? gate.getStats() : null,
  };
}
