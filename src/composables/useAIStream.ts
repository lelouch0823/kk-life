import { ref, computed, onScopeDispose, getCurrentScope } from 'vue';
import { API as API_URLS } from '@/utils/constants';
import { SSEParser } from '@/utils/streaming';
import { isAbortError } from '@/utils/app-error';
import { useSmoothTypewriter } from '@/composables/useSmoothTypewriter';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { classifyStreamFailure } from '@/composables/ai/streamErrorState';
import {
  ACTION_TERMINAL_STATUS_BY_EVENT,
  createInitialAIChatSessionState,
  extractActionEventMessage,
  finalizeAIChatSessionState,
  reduceAIChatSessionEvent,
} from '@/composables/ai/chatSessionState';

/* global TextDecoder */

interface StreamSanitizerOptions {
  dangerTags?: string[];
  carryLimit?: number;
}

interface StreamSanitizer {
  push: (text: string) => string;
  flush: () => string;
  reset: () => void;
}

interface AIStreamEvent {
  type: string;
  data?: Record<string, unknown>;
}

interface StreamState {
  actionCard?: { type: string; [key: string]: unknown } | null;
  toolStatus?: string;
  fullContent?: string;
  displayedContent?: string;
}

interface ClassifiedStreamError {
  message: string;
  isImageError: boolean;
  isHandled: boolean;
  kind: string;
}

const ACTION_TERMINAL_MESSAGE_EVENT_TYPES = new Set(Object.keys(ACTION_TERMINAL_STATUS_BY_EVENT));

const ACTION_SESSION_EVENT_TYPES = new Set([
  'slot_request',
  'action_preview',
  'action_submitted',
  'action_result',
  'action_error',
  ...ACTION_TERMINAL_MESSAGE_EVENT_TYPES,
]);

/**
 * SOTA AI 流式数据处理 Composable
 * - 持有活跃 `ReadableStreamDefaultReader`，`cancel()` 同步执行 `reader.cancel()` + `abort()` + 停止打字机，
 *   彻底根治 SSE 流挂起时的停止按钮死锁；
 * - 单次 reducer 消费事件，EOF 补齐 `TextDecoder.decode()` 与 `SSEParser.flush()`。
 */
export function createStreamSanitizer(options: StreamSanitizerOptions = {}): StreamSanitizer {
  const dangerTags =
    Array.isArray(options.dangerTags) && options.dangerTags.length > 0
      ? options.dangerTags
      : [
          'tools',
          'call',
          'arg_key',
          'arg_value',
          'function_name',
          'parameters',
          'tool_code',
          'thought',
          'think',
          'reasoning',
        ];
  const carryLimit = Number.isFinite(options.carryLimit) ? options.carryLimit! : 256;
  const tagPattern = new RegExp(`</?(?:${dangerTags.join('|')})[^>]*>`, 'gi');
  let carry = '';

  return {
    push(text: string): string {
      const incoming = String(text || '');
      if (!incoming) return '';

      const merged = carry + incoming;
      const cleaned = merged.replace(tagPattern, '');
      if (cleaned.length <= carryLimit) {
        carry = cleaned;
        return '';
      }

      const emit = cleaned.slice(0, -carryLimit);
      carry = cleaned.slice(-carryLimit);
      return emit;
    },
    flush(): string {
      const finalText = carry.replace(tagPattern, '');
      carry = '';
      return finalText;
    },
    reset(): void {
      carry = '';
    },
  };
}

export function classifyAIStreamError(rawMessage = ''): ClassifiedStreamError {
  const message = String(rawMessage || '');
  const lower = message.toLowerCase();
  const hasBadRequestMarker = lower.includes('400') || lower.includes('invalid_parameter');
  const hasImageMarker = [
    'image',
    'vision',
    'multimodal',
    'image_url',
    'input_image',
    'not support',
    'not_supported',
  ].some((keyword) => lower.includes(keyword));
  const hasFormatMarker = [
    'data:image',
    'base64',
    'invalid image',
    'invalid_image',
    'invalid image_url',
    'invalid_image_url',
    'image_url.url',
    'unsupported image format',
    'unsupported_format',
    'format not supported',
  ].some((keyword) => lower.includes(keyword));
  const hasCapabilityMarker = [
    'vision not supported',
    'multimodal not supported',
    'does not support image',
    'model not support image',
    'model does not support image',
  ].some((keyword) => lower.includes(keyword));
  const isImageError = hasBadRequestMarker && hasImageMarker;
  let kind = 'generic';
  if (isImageError && hasFormatMarker) {
    kind = 'image_input_format';
  } else if (isImageError && hasCapabilityMarker) {
    kind = 'model_capability';
  } else if (isImageError) {
    kind = 'image_generic';
  }

  return {
    message,
    isImageError,
    isHandled: isImageError,
    kind,
  };
}

export function reduceAIStreamEvent(
  event: AIStreamEvent,
  state: StreamState,
  { publishRefresh }: { publishRefresh?: (data: Record<string, unknown>) => void } = {}
): boolean {
  if (!event || typeof event !== 'object') return false;

  if (event.type === 'module_refresh') {
    publishRefresh?.(event.data || {});
    return true;
  }

  const nextState = reduceAIChatSessionEvent(event, {
    ...createInitialAIChatSessionState(),
    toolStatus: state.toolStatus || '',
    fullContent: state.fullContent || '',
    displayedContent: state.displayedContent || '',
    actionState: {
      status:
        state.actionCard?.type === 'slot_request'
          ? 'collecting_slots'
          : state.actionCard?.type === 'action_preview'
            ? 'awaiting_confirmation'
            : state.actionCard?.type === 'action_result'
              ? 'submitted'
              : 'idle',
      card: state.actionCard || null,
      error: null,
    },
  });

  if (nextState.actionState.card || ACTION_TERMINAL_MESSAGE_EVENT_TYPES.has(event.type)) {
    state.actionCard = nextState.actionState.card ?? null;
    if (Object.prototype.hasOwnProperty.call(state, 'toolStatus')) {
      state.toolStatus = nextState.toolStatus;
    }
    if (Object.prototype.hasOwnProperty.call(state, 'fullContent')) {
      state.fullContent = nextState.fullContent;
    }
    if (Object.prototype.hasOwnProperty.call(state, 'displayedContent')) {
      state.displayedContent = nextState.displayedContent;
    }
    return true;
  }

  return false;
}

export function useAIStream(options: { endpoint?: string } = {}) {
  const defaultEndpoint = options.endpoint || API_URLS.AI.STREAM;
  const { t } = useI18n();
  const { addToast } = useToast();
  const { requestAuth } = useRequestAdapters();
  const { publishRefresh } = useAppRefreshBus();

  const isLoading = ref(false);
  const isStreaming = ref(false);
  const toolStatus = ref('');
  const actionCard = ref<{ type: string; [key: string]: unknown } | null>(null);
  const sessionState = ref(createInitialAIChatSessionState());

  // 请求取消控制器、活跃流 reader 与请求序号
  let abortController: AbortController | null = null;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let activeStreamSeq = 0;

  const {
    fullContent,
    displayedContent,
    isTyping,
    push: pushToTypewriter,
    finish: finishTypewriter,
    reset: resetTypewriter,
  } = useSmoothTypewriter();

  const stopActiveStreamHandles = (): void => {
    if (activeReader) {
      const readerToCancel = activeReader;
      activeReader = null;
      readerToCancel.cancel?.().catch(() => {});
    }
    if (abortController) {
      const controllerToAbort = abortController;
      abortController = null;
      controllerToAbort.abort();
    }
  };

  // 组件卸载时自动取消请求与流读取
  if (getCurrentScope()) {
    onScopeDispose(() => {
      activeStreamSeq += 1;
      stopActiveStreamHandles();
    });
  }

  /**
   * 发起流式 AI 请求
   */
  const stream = async ({
    messages,
    context,
    endpoint,
  }: {
    messages: unknown[];
    context: Record<string, unknown>;
    endpoint?: string;
  }): Promise<void> => {
    const targetEndpoint = endpoint || defaultEndpoint;
    const requestSeq = ++activeStreamSeq;
    stopActiveStreamHandles();
    const currentController = new AbortController();
    abortController = currentController;

    isLoading.value = true;
    isStreaming.value = false;
    toolStatus.value = '';
    actionCard.value = null;
    sessionState.value = reduceAIChatSessionEvent({ type: 'request_started' }, sessionState.value);
    resetTypewriter();

    const syncSessionState = (
      nextState: ReturnType<typeof createInitialAIChatSessionState>
    ): void => {
      if (requestSeq !== activeStreamSeq) return;
      sessionState.value = nextState;
      toolStatus.value = nextState.toolStatus as string;
      actionCard.value = nextState.actionState?.card ?? null;
    };

    const handleParsedEvents = (
      parsedEvents: AIStreamEvent[],
      sanitizer: StreamSanitizer,
      reader: ReadableStreamDefaultReader<Uint8Array>
    ): boolean => {
      for (const event of parsedEvents) {
        if (requestSeq !== activeStreamSeq) {
          reader.cancel?.().catch(() => {});
          return false;
        }
        if (!event || typeof event !== 'object') continue;

        if (event.type === 'module_refresh') {
          publishRefresh(event.data || {});
          continue;
        }

        // 单次 reducer 消费动作卡片与终态事件（消除重复 reduce）
        if (ACTION_SESSION_EVENT_TYPES.has(event.type)) {
          syncSessionState(reduceAIChatSessionEvent(event, sessionState.value));
          if (ACTION_TERMINAL_MESSAGE_EVENT_TYPES.has(event.type)) {
            const message =
              extractActionEventMessage(event.data) ||
              t(
                event.type === 'action_cancelled'
                  ? 'ai.actionCancelled'
                  : event.type === 'action_denied'
                    ? 'ai.actionDenied'
                    : 'ai.actionConflict',
                event.type === 'action_cancelled'
                  ? '已取消当前写操作。'
                  : event.type === 'action_denied'
                    ? '当前账号没有执行该 AI 写操作的权限。'
                    : '当前写操作存在并发或状态冲突，请稍后重试。'
              );
            // 同步推进打字机目标与显示缓冲，确保 finalizeAssistantDraft 不会将空草稿静默丢弃
            pushToTypewriter(message);
            finishTypewriter?.();
            if (event.type === 'action_denied' || event.type === 'action_conflict') {
              addToast({
                message,
                type: event.type === 'action_denied' ? 'error' : 'warning',
              });
            }
          }
          continue;
        }

        if (event.type === 'text_delta' && typeof event.data?.content === 'string') {
          const cleaned = sanitizer.push(event.data.content);
          if (cleaned) {
            syncSessionState(
              reduceAIChatSessionEvent(
                { type: 'text_delta', data: { content: cleaned } },
                sessionState.value
              )
            );
            pushToTypewriter(cleaned);
          }
        } else if (event.type === 'content_block' && typeof event.data?.content === 'string') {
          syncSessionState(
            reduceAIChatSessionEvent(
              { type: 'content_block', data: { content: event.data.content } },
              sessionState.value
            )
          );
          pushToTypewriter(event.data.content);
        } else if (event.type === 'tool_call' || event.type === 'tool_result') {
          syncSessionState(reduceAIChatSessionEvent(event, sessionState.value));
        } else if (event.type === 'model_switch') {
          addToast({
            message: t('ai.modelSwitch'),
            type: 'info',
          });
        } else if (event.type === 'error') {
          syncSessionState(reduceAIChatSessionEvent(event, sessionState.value));
          const structured = classifyStreamFailure(event.data || {});
          if (structured.category === 'tool_error' || structured.category === 'action_error') {
            addToast({ message: structured.userMessage || t('ai.error'), type: 'error' });
            const structuredError = new Error(structured.userMessage || 'Stream Error');
            (structuredError as Error & { isHandled: boolean; category: string }).isHandled = true;
            (structuredError as Error & { isHandled: boolean; category: string }).category =
              structured.category;
            throw structuredError;
          }
          const errorMessage = typeof event.data?.message === 'string' ? event.data.message : '';
          const classified = classifyAIStreamError(errorMessage);
          if (classified.kind === 'image_input_format') {
            addToast({
              message: t(
                'ai.imageInputNotSupported',
                '当前 API 网关不接受该图片输入格式，请优先使用 JPG/PNG，或切换支持 data URL 的多模态模型。'
              ),
              type: 'error',
            });
          } else if (classified.isImageError) {
            addToast({
              message: t(
                'ai.modelImageNotSupported',
                '当前模型不支持识别图片，请移除图片或切换模型。'
              ),
              type: 'error',
            });
          } else {
            addToast({ message: classified.message || t('ai.error'), type: 'error' });
          }

          const error = new Error(classified.message || 'Stream Error');
          (
            error as Error & { isHandled: boolean; isImageError: boolean; imageErrorKind: string }
          ).isHandled = true;
          (
            error as Error & { isHandled: boolean; isImageError: boolean; imageErrorKind: string }
          ).isImageError = classified.isImageError;
          (
            error as Error & { isHandled: boolean; isImageError: boolean; imageErrorKind: string }
          ).imageErrorKind = classified.kind;
          throw error;
        }
      }
      return true;
    };

    try {
      const response = await requestAuth(targetEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages, context }),
        signal: currentController.signal,
        // SSE 流式请求必须禁用 30s 默认超时，防止慢思考/多步工具调用被强杀
        timeout: 0,
      });

      if (requestSeq !== activeStreamSeq) {
        response.body?.cancel?.().catch(() => {});
        return;
      }

      isLoading.value = false;
      isStreaming.value = true;

      if (!response.body) {
        throw new Error(t('ai.streamEmptyBody', '响应体为空，无法读取流数据'));
      }
      const reader = response.body.getReader();
      activeReader = reader;
      const decoder = new TextDecoder();
      const parser = new SSEParser();
      const sanitizer = createStreamSanitizer();

      while (true) {
        const { done, value } = await reader.read();
        if (requestSeq !== activeStreamSeq) {
          reader.cancel?.().catch(() => {});
          return;
        }
        if (done) break;

        const chunk = decoder.decode(value, { stream: true });
        const parsedEvents = parser.feed(chunk);
        if (!handleParsedEvents(parsedEvents, sanitizer, reader)) {
          return;
        }
      }

      if (requestSeq !== activeStreamSeq) return;

      // EOF 冲刷：补齐尾部多字节 UTF-8 与未带尾空行的 SSE 事件
      const trailingText = decoder.decode();
      if (trailingText) {
        const trailingEvents = parser.feed(trailingText);
        if (!handleParsedEvents(trailingEvents, sanitizer, reader)) return;
      }
      if (typeof parser.flush === 'function') {
        const flushedEvents = parser.flush();
        if (!handleParsedEvents(flushedEvents, sanitizer, reader)) return;
      }

      const finalSanitized = sanitizer.flush();
      if (finalSanitized) {
        syncSessionState(
          reduceAIChatSessionEvent(
            { type: 'text_delta', data: { content: finalSanitized } },
            sessionState.value
          )
        );
        pushToTypewriter(finalSanitized);
      }
      syncSessionState(finalizeAIChatSessionState(sessionState.value));
    } catch (err) {
      if (requestSeq !== activeStreamSeq) {
        return;
      }
      if (isAbortError(err)) {
        return;
      }
      console.error('AI Stream Error:', err);
      if (!(err as Error & { isHandled?: boolean }).isHandled) {
        addToast({ message: t('ai.networkError'), type: 'error' });
      }
      throw err;
    } finally {
      if (activeReader && requestSeq === activeStreamSeq) {
        activeReader = null;
      }
      if (requestSeq === activeStreamSeq) {
        isLoading.value = false;
        isStreaming.value = false;
        toolStatus.value = '';
      }
      if (abortController === currentController) {
        abortController = null;
      }
    }
  };

  /**
   * 立即取消当前进行中的请求与底层流读取（同步释放 reader，绝不死锁）
   */
  const cancel = (): void => {
    activeStreamSeq += 1;
    stopActiveStreamHandles();
    // 把打字机缓冲区已有文字立刻落定显示，不再后台空跑 RAF
    finishTypewriter?.();
    isLoading.value = false;
    isStreaming.value = false;
    toolStatus.value = '';
  };

  // 修复尾帧闪烁：已有正文输出时不再因打字机短暂停顿闪回“正在思考中”
  const isThinking = computed(() => {
    if (isLoading.value) return true;
    if (isStreaming.value) {
      if (toolStatus.value) return true;
      if (!fullContent.value?.trim() && !displayedContent.value?.trim()) return true;
    }
    return false;
  });

  return {
    stream,
    cancel,
    fullContent,
    displayedContent,
    isTyping,
    isLoading,
    isStreaming,
    isThinking,
    toolStatus,
    actionCard,
    resetStream: resetTypewriter,
  };
}
