import { normalizeConcurrency } from '../lib/async/runConcurrent.js';

export const DEFAULT_TOOL_CONCURRENCY = 4;
export const DEFAULT_TOOL_TIMEOUT_MS = 10000;

function getAbortReason(requestContext) {
  return requestContext?.getAbortReason?.() || requestContext?.signal?.reason || 'aborted';
}

async function withToolTimeoutAndAbort(task, timeoutMs, signal = null) {
  if (signal?.aborted) {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  }

  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (!hasTimeout && !signal) {
    return task();
  }

  let timerId = null;
  let onAbort = null;
  const racers = [Promise.resolve().then(() => task())];

  if (hasTimeout) {
    racers.push(
      new Promise((_, reject) => {
        timerId = setTimeout(() => {
          const error = new Error(`Tool timed out after ${timeoutMs}ms`);
          error.name = 'TimeoutError';
          reject(error);
        }, timeoutMs);
      })
    );
  }

  if (signal && typeof signal.addEventListener === 'function') {
    racers.push(
      new Promise((_, reject) => {
        onAbort = () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    );
  }

  try {
    return await Promise.race(racers);
  } finally {
    if (timerId !== null) clearTimeout(timerId);
    if (onAbort && signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function createSkippedEnvelope(toolCall, reason) {
  return {
    toolCallId: toolCall.id,
    name: toolCall.name,
    status: 'skipped',
    output: null,
    error: reason,
  };
}

export async function runToolOrchestration({
  toolCalls = [],
  executeTool,
  concurrency = 1,
  timeoutMs = 0,
  requestContext = null,
} = {}) {
  const normalizedCalls = Array.isArray(toolCalls) ? toolCalls : [];
  const results = new Array(normalizedCalls.length);
  const limit = normalizeConcurrency(concurrency, normalizedCalls.length || 1);
  const signal = requestContext?.signal || null;
  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < normalizedCalls.length) {
      if (signal?.aborted) {
        break;
      }
      const currentIndex = nextIndex;
      nextIndex += 1;
      const toolCall = normalizedCalls[currentIndex];

      try {
        const output = await withToolTimeoutAndAbort(
          () => executeTool(toolCall.name, toolCall.arguments, toolCall),
          timeoutMs,
          signal
        );
        results[currentIndex] = {
          toolCallId: toolCall.id,
          name: toolCall.name,
          status: 'success',
          output,
          error: null,
        };
      } catch (error) {
        if (error?.name === 'TimeoutError') {
          results[currentIndex] = {
            toolCallId: toolCall.id,
            name: toolCall.name,
            status: 'timeout',
            output: null,
            error: error.message,
          };
          continue;
        }

        if (signal?.aborted || error?.name === 'AbortError') {
          results[currentIndex] = {
            toolCallId: toolCall.id,
            name: toolCall.name,
            status: 'aborted',
            output: null,
            error: getAbortReason(requestContext),
          };
          break;
        }

        results[currentIndex] = {
          toolCallId: toolCall.id,
          name: toolCall.name,
          status: 'failure',
          output: null,
          error: error?.message || 'Tool execution failed',
        };
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));

  if (signal?.aborted) {
    const reason = getAbortReason(requestContext);
    for (let i = 0; i < normalizedCalls.length; i += 1) {
      if (!results[i]) {
        results[i] = createSkippedEnvelope(normalizedCalls[i], reason);
      }
    }
  }

  const executedToolNames = Array.from(
    new Set(
      results
        .filter((item) => item && item.status === 'success' && item.name)
        .map((item) => item.name)
    )
  );

  return {
    results,
    executedToolNames,
  };
}
