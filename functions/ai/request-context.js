import { generateId } from '../api/utils/id.js';

function createAbortError(reason) {
  const error = new Error(`AI request aborted: ${reason}`);
  error.name = 'AbortError';
  error.code = 'AI_REQUEST_ABORTED';
  error.reason = reason;
  return error;
}

export function createAIRequestContext(input = {}) {
  const controller =
    input.controller instanceof AbortController ? input.controller : new AbortController();
  let abortReason = null;
  const spans = [];
  const requestId = input.requestId || generateId();
  const traceId = String(input.traceId || '').trim() || generateId();

  // 粘性中止原因（仅记录首个触发原因）
  const setAbortReason = (reason) => {
    if (abortReason === null) {
      abortReason = reason;
    }
  };

  // 绑定外部 AbortSignal 并支持 dispose 主动卸载，避免监听器残留
  const externalSignal = input.signal;
  let onExternalAbort = null;
  if (externalSignal instanceof AbortSignal) {
    if (externalSignal.aborted) {
      const reason = externalSignal.reason || 'external_abort';
      setAbortReason(reason);
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
    } else {
      onExternalAbort = () => {
        const reason = externalSignal.reason || 'external_abort';
        setAbortReason(reason);
        if (!controller.signal.aborted) {
          controller.abort(reason);
        }
      };
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    requestId,
    traceId,
    userId: input.userId || null,
    routeType: input.routeType || null,
    deadline: input.deadline || null,
    signal: controller.signal,
    abort(reason = 'aborted') {
      setAbortReason(reason);
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
    },
    dispose() {
      if (externalSignal && onExternalAbort) {
        try {
          externalSignal.removeEventListener('abort', onExternalAbort);
        } catch {
          // ignore cleanup failures
        }
        onExternalAbort = null;
      }
    },
    getAbortReason() {
      return abortReason || controller.signal.reason || null;
    },
    addSpan(span = {}) {
      spans.push({
        ...span,
        requestId,
        createdAt: Number(span.createdAt || Date.now()),
      });
    },
    getSpans() {
      return [...spans];
    },
  };
}

export function throwIfAborted(signal, getReason = () => signal?.reason || 'aborted') {
  if (!signal?.aborted) return;
  throw createAbortError(getReason());
}

export function createStructuredAbortError(reason = 'aborted') {
  return createAbortError(reason);
}
