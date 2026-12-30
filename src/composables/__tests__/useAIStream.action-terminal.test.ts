/**
 * H1 回归验证：流式链路真实消费 action_cancelled / action_denied / action_conflict SSE 事件，
 * 并与 useAIChatSession 协同确保 AIChatWidget finalizeAssistantDraft 不会静默丢弃回复。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';
import { mount } from '@vue/test-utils';
import { useAIStream, reduceAIStreamEvent } from '../useAIStream';
import { useAIChatSession } from '../useAIChatSession';

const mocks = vi.hoisted(() => ({
  addToast: vi.fn(),
  requestAuth: vi.fn(),
  publishRefresh: vi.fn(),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));
vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_key: string, fallback?: string) => fallback || _key }),
}));
vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({ requestAuth: mocks.requestAuth }),
}));
vi.mock('@/composables/useAppRefreshBus', () => ({
  useAppRefreshBus: () => ({ publishRefresh: mocks.publishRefresh }),
}));
vi.mock('@/utils/ai-markdown', () => ({
  renderMarkdown: (s: string) => s,
  fixIncompleteMarkdown: (s: string) => s,
}));
vi.mock('@/utils/performance', () => ({
  throttle: (fn: (...args: unknown[]) => unknown) => Object.assign(fn, { cancel: vi.fn() }),
}));

function sseBody(
  events: Array<{ type: string; data: Record<string, unknown> }>
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(
          encoder.encode(`event: ${evt.type}\ndata: ${JSON.stringify(evt.data)}\n\n`)
        );
      }
      controller.close();
    },
  });
}

function mountHarness() {
  let streamApi: ReturnType<typeof useAIStream>;
  let chatApi: ReturnType<typeof useAIChatSession>;
  const Harness = defineComponent({
    setup() {
      streamApi = useAIStream();
      chatApi = useAIChatSession({
        storageKey: 'ai-chat-h1-test',
        renderAssistantHtml: (s: string) => s,
      });
      return () => null;
    },
  });
  const wrapper = mount(Harness);
  return { wrapper, streamApi: streamApi!, chatApi: chatApi! };
}

describe('H1: useAIStream terminal action SSE events', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  it('action_cancelled clears preview card and preserves assistant reply without toast', async () => {
    mocks.requestAuth.mockResolvedValueOnce(
      new Response(
        sseBody([
          {
            type: 'action_preview',
            data: { sessionId: 's-1', entityType: 'order', title: '订单预览' },
          },
          { type: 'action_cancelled', data: { sessionId: 's-1', message: '已取消当前创建操作。' } },
          { type: 'done', data: {} },
        ])
      )
    );

    const { wrapper, streamApi, chatApi } = mountHarness();
    chatApi.beginAssistantDraft();
    await streamApi.stream({
      messages: [{ role: 'user', content: '取消' }],
      context: { actionSessionId: 's-1' },
    });
    // 复刻 AIChatWidget sendMessage 收尾逻辑
    const lastMsg = chatApi.messages.value[chatApi.messages.value.length - 1];
    expect(lastMsg.role).toBe('assistant');
    chatApi.finalizeAssistantDraft(streamApi.fullContent.value);

    expect(streamApi.actionCard.value).toBeNull();
    expect(streamApi.toolStatus.value).toBe('');
    expect(streamApi.fullContent.value).toBe('已取消当前创建操作。');
    expect(streamApi.displayedContent.value).toBe('已取消当前创建操作。');
    expect(chatApi.messages.value[chatApi.messages.value.length - 1].content).toBe(
      '已取消当前创建操作。'
    );
    expect(mocks.addToast).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('action_denied clears card, writes assistant message and emits error toast', async () => {
    mocks.requestAuth.mockResolvedValueOnce(
      new Response(
        sseBody([
          {
            type: 'action_denied',
            data: { sessionId: 's-2', message: '当前账号没有执行该 AI 写操作的权限。' },
          },
          { type: 'done', data: {} },
        ])
      )
    );

    const { wrapper, streamApi, chatApi } = mountHarness();
    chatApi.beginAssistantDraft();
    await streamApi.stream({
      messages: [{ role: 'user', content: '确认' }],
      context: { actionSessionId: 's-2' },
    });
    chatApi.finalizeAssistantDraft(streamApi.fullContent.value);

    expect(streamApi.actionCard.value).toBeNull();
    expect(chatApi.messages.value[chatApi.messages.value.length - 1].content).toBe(
      '当前账号没有执行该 AI 写操作的权限。'
    );
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenCalledWith({
      message: '当前账号没有执行该 AI 写操作的权限。',
      type: 'error',
    });
    wrapper.unmount();
  });

  it('action_conflict clears card, uses successMessage fallback and emits warning toast', async () => {
    mocks.requestAuth.mockResolvedValueOnce(
      new Response(
        sseBody([
          {
            type: 'action_conflict',
            data: { sessionId: 's-3', successMessage: '该操作正在提交中，请勿重复确认。' },
          },
          { type: 'done', data: {} },
        ])
      )
    );

    const { wrapper, streamApi, chatApi } = mountHarness();
    chatApi.beginAssistantDraft();
    await streamApi.stream({
      messages: [{ role: 'user', content: '确认' }],
      context: { actionSessionId: 's-3' },
    });
    chatApi.finalizeAssistantDraft(streamApi.fullContent.value);

    expect(streamApi.actionCard.value).toBeNull();
    expect(chatApi.messages.value[chatApi.messages.value.length - 1].content).toBe(
      '该操作正在提交中，请勿重复确认。'
    );
    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenCalledWith({
      message: '该操作正在提交中，请勿重复确认。',
      type: 'warning',
    });
    wrapper.unmount();
  });

  it('reduceAIStreamEvent handles terminal events on plain state objects', () => {
    const state = {
      actionCard: { type: 'action_preview', sessionId: 's-4' },
      toolStatus: '',
      fullContent: '',
      displayedContent: '',
    };
    const handled = reduceAIStreamEvent(
      { type: 'action_conflict', data: { message: '提交冲突' } },
      state
    );
    expect(handled).toBe(true);
    expect(state.actionCard).toBeNull();
    expect(state.fullContent).toBe('提交冲突');
  });
});
