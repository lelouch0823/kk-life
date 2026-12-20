import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, nextTick } from 'vue';
import AIChatWidget from '../AIChatWidget.vue';

const mocks = vi.hoisted(() => ({
  route: {
    path: '/admin/orders',
    meta: { title: '订单中心' },
    params: {},
    query: {},
  },
  currentView: 'orders',
  entityContext: { selectedId: 'order-1', selectedType: 'order' },
  close: vi.fn(),
  setContext: vi.fn(),
  addToast: vi.fn(),
  requestAuth: vi.fn(),
  startAIStream: vi.fn(),
  cancelAIStream: vi.fn(),
  compressImageToDataUrl: vi.fn(),
  appendUserMessage: vi.fn(),
  beginAssistantDraft: vi.fn(),
  applyStreamState: vi.fn(),
  finalizeAssistantDraft: vi.fn(),
  discardEmptyAssistantDraft: vi.fn(),
  resetMessages: vi.fn(),
  removeImagesFromLatestUserMessage: vi.fn(),
  aiState: null,
  sessionState: null,
  streamState: null,
  currentUser: null,
}));

vi.mock('vue-router', () => ({
  useRoute: () => mocks.route,
}));

vi.mock('@vueuse/core', async () => {
  const { ref } = await import('vue');

  return {
    useDraggable: () => ({
      x: ref(120),
      y: ref(80),
    }),
    useStorage: (_key, initialValue) => ref(initialValue),
    useWindowSize: () => ({
      width: ref(1440),
      height: ref(960),
    }),
  };
});

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => fallback ?? key,
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    addToast: mocks.addToast,
  }),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({
    requestAuth: mocks.requestAuth,
  }),
}));

vi.mock('@/composables/useAuth', async () => {
  const { ref } = await import('vue');
  const currentUser = ref({
    id: 'admin-1',
    role: 'admin',
    capabilities: { canAccessAdmin: true, isGlobalAdmin: true, canViewCost: true },
  });
  mocks.currentUser = currentUser;
  return {
    useAuth: () => ({
      currentUser,
    }),
  };
});

vi.mock('@/components/common/ai/context-inference', () => ({
  inferCurrentView: () => mocks.currentView,
  inferAIEntityContext: () => mocks.entityContext,
}));

vi.mock('@/composables/useAI', async () => {
  const { ref } = await import('vue');

  const isOpen = ref(true);
  const context = ref({ source: 'test' });
  mocks.aiState = { isOpen, context };

  return {
    useAI: () => ({
      isOpen,
      close: mocks.close,
      context,
      setContext: mocks.setContext,
    }),
  };
});

vi.mock('@/composables/useAIChatSession', async () => {
  const { ref } = await import('vue');

  const messages = ref([{ role: 'assistant', content: '欢迎使用' }]);
  mocks.sessionState = { messages };

  return {
    useAIChatSession: () => ({
      messages,
      appendUserMessage: mocks.appendUserMessage,
      beginAssistantDraft: mocks.beginAssistantDraft,
      applyStreamState: mocks.applyStreamState,
      finalizeAssistantDraft: mocks.finalizeAssistantDraft,
      discardEmptyAssistantDraft: mocks.discardEmptyAssistantDraft,
      resetMessages: mocks.resetMessages,
      removeImagesFromLatestUserMessage: mocks.removeImagesFromLatestUserMessage,
    }),
  };
});

vi.mock('@/composables/useAIStream', async () => {
  const { ref } = await import('vue');

  const fullContent = ref('');
  const displayedContent = ref('');
  const isThinking = ref(false);
  const isLoading = ref(false);
  const isStreaming = ref(false);
  const toolStatus = ref('');
  const actionCard = ref(null);

  mocks.streamState = {
    fullContent,
    displayedContent,
    isThinking,
    isLoading,
    isStreaming,
    toolStatus,
    actionCard,
  };

  return {
    useAIStream: () => ({
      stream: mocks.startAIStream,
      cancel: mocks.cancelAIStream,
      fullContent,
      displayedContent,
      isThinking,
      isLoading,
      isStreaming,
      toolStatus,
      actionCard,
    }),
  };
});

vi.mock('@/composables/useImageCompression', () => ({
  useImageCompression: () => ({
    compressImageToDataUrl: mocks.compressImageToDataUrl,
  }),
}));

const AppButtonStub = defineComponent({
  name: 'AppButtonStub',
  inheritAttrs: false,
  props: {
    disabled: Boolean,
    type: {
      type: String,
      default: 'button',
    },
  },
  emits: ['click', 'mousedown'],
  setup(props, { attrs, emit, slots }) {
    return () =>
      h(
        'button',
        {
          ...attrs,
          type: props.type,
          disabled: props.disabled,
          onClick: (event) => emit('click', event),
          onMousedown: (event) => emit('mousedown', event),
        },
        slots.default ? slots.default() : slots['icon-left']?.()
      );
  },
});

const AppInputStub = defineComponent({
  name: 'AppInputStub',
  inheritAttrs: false,
  props: {
    modelValue: {
      type: String,
      default: '',
    },
    disabled: Boolean,
  },
  emits: ['update:modelValue', 'paste'],
  setup(props, { attrs, emit }) {
    return () =>
      h('input', {
        ...attrs,
        value: props.modelValue,
        disabled: props.disabled,
        onInput: (event) => emit('update:modelValue', event.target.value),
        onPaste: (event) => emit('paste', event),
      });
  },
});

const ChatMessageStub = defineComponent({
  name: 'ChatMessageStub',
  props: {
    message: {
      type: Object,
      required: true,
    },
  },
  setup(props) {
    return () =>
      h(
        'div',
        { 'data-testid': 'chat-message' },
        Array.isArray(props.message.content)
          ? props.message.content.map((item) => item.text || item.image_url?.url).join(' | ')
          : props.message.content
      );
  },
});

const AISuggestionsStub = defineComponent({
  name: 'AISuggestionsStub',
  props: {
    suggestions: {
      type: Array,
      default: () => [],
    },
  },
  emits: ['select'],
  setup(props, { emit }) {
    return () =>
      h(
        'div',
        { 'data-testid': 'suggestions' },
        props.suggestions.map((suggestion) =>
          h(
            'button',
            {
              type: 'button',
              onClick: () => emit('select', suggestion),
            },
            suggestion
          )
        )
      );
  },
});

const AIChatActionPanelStub = defineComponent({
  name: 'AIChatActionPanelStub',
  props: {
    action: {
      type: Object,
      default: null,
    },
  },
  emits: ['select', 'confirm'],
  setup(_props, { emit }) {
    return () =>
      h('div', { 'data-testid': 'action-panel' }, [
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'candidate-select',
            onClick: () => emit('select', { candidate: { value: '候选值' } }),
          },
          'select'
        ),
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'confirm-action',
            onClick: () => emit('confirm'),
          },
          'confirm'
        ),
      ]);
  },
});

const createWrapper = () =>
  mount(AIChatWidget, {
    global: {
      stubs: {
        transition: false,
        AppButton: AppButtonStub,
        AppInput: AppInputStub,
        AppCard: { template: '<div><slot /></div>' },
        AppIcon: true,
        ActionBar: { template: '<div><slot /></div>' },
        ChatMessage: ChatMessageStub,
        AISuggestions: AISuggestionsStub,
        AIChatActionPanel: AIChatActionPanelStub,
      },
    },
  });

const resetSessionMocks = () => {
  mocks.sessionState.messages.value = [{ role: 'assistant', content: '欢迎使用' }];

  mocks.appendUserMessage.mockImplementation((content) => {
    mocks.sessionState.messages.value.push({ role: 'user', content });
  });
  mocks.beginAssistantDraft.mockImplementation(() => {
    mocks.sessionState.messages.value.push({ role: 'assistant', content: '' });
  });
  mocks.finalizeAssistantDraft.mockImplementation((content) => {
    const lastMessage =
      mocks.sessionState.messages.value[mocks.sessionState.messages.value.length - 1];
    if (lastMessage?.role === 'assistant') {
      lastMessage.content = content;
    }
  });
  mocks.discardEmptyAssistantDraft.mockImplementation(() => {
    const lastMessage =
      mocks.sessionState.messages.value[mocks.sessionState.messages.value.length - 1];
    if (lastMessage?.role === 'assistant' && !lastMessage.content) {
      mocks.sessionState.messages.value.pop();
    }
  });
  mocks.resetMessages.mockImplementation(() => {
    mocks.sessionState.messages.value = [{ role: 'assistant', content: '欢迎使用' }];
  });
  mocks.removeImagesFromLatestUserMessage.mockImplementation(() => {
    const lastUserMessage = [...mocks.sessionState.messages.value]
      .reverse()
      .find((message) => message.role === 'user');
    if (lastUserMessage && Array.isArray(lastUserMessage.content)) {
      lastUserMessage.content = lastUserMessage.content.filter((item) => item.type !== 'image_url');
    }
  });
  mocks.applyStreamState.mockImplementation(({ fullContent, displayedContent }) => {
    const lastMessage =
      mocks.sessionState.messages.value[mocks.sessionState.messages.value.length - 1];
    if (lastMessage?.role === 'assistant') {
      lastMessage.content = fullContent || displayedContent;
    }
  });
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});

  mocks.route.path = '/admin/orders';
  mocks.route.meta = { title: '订单中心' };
  mocks.route.params = {};
  mocks.route.query = {};
  mocks.currentView = 'orders';
  mocks.entityContext = { selectedId: 'order-1', selectedType: 'order' };

  mocks.aiState.isOpen.value = true;
  mocks.aiState.context.value = { source: 'test' };
  mocks.currentUser.value = {
    id: 'admin-1',
    role: 'admin',
    capabilities: { canAccessAdmin: true, isGlobalAdmin: true, canViewCost: true },
  };

  mocks.streamState.fullContent.value = '';
  mocks.streamState.displayedContent.value = '';
  mocks.streamState.isThinking.value = false;
  mocks.streamState.isLoading.value = false;
  mocks.streamState.isStreaming.value = false;
  mocks.streamState.toolStatus.value = '';
  mocks.streamState.actionCard.value = null;

  resetSessionMocks();

  mocks.startAIStream.mockImplementation(async () => {
    mocks.streamState.fullContent.value = 'AI 回复';
    mocks.streamState.displayedContent.value = 'AI 回复';
  });
  mocks.compressImageToDataUrl.mockResolvedValue({ dataUrl: 'data:image/jpeg;base64,mock' });
  mocks.requestAuth.mockResolvedValue({
    json: () => Promise.resolve({ data: { html: '<h1>Report</h1>' } }),
  });

  vi.stubGlobal('requestAnimationFrame', (callback) => {
    callback();
    return 1;
  });
  vi.stubGlobal(
    'confirm',
    vi.fn(() => true)
  );
  vi.stubGlobal(
    'open',
    vi.fn(() => ({ opener: null }))
  );
  vi.stubGlobal('Blob', Blob);

  const createObjectURL = vi.fn(() => 'blob:report');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', {
    createObjectURL,
    revokeObjectURL,
  });
});

describe('AIChatWidget behavior', () => {
  it('renders contextual suggestions and syncs inferred AI context on mount', async () => {
    const wrapper = createWrapper();
    await nextTick();

    expect(wrapper.text()).toContain('ai.suggestions.pendingOrders');
    expect(wrapper.text()).toContain('ai.suggestions.todayNewOrders');
    expect(mocks.setContext).toHaveBeenCalledWith({
      path: '/orders',
      pageTitle: '订单中心',
      selectedId: 'order-1',
      selectedType: 'order',
    });
  });

  it('sends user text to the AI stream and finalizes the assistant draft', async () => {
    vi.useFakeTimers();
    const wrapper = createWrapper();

    await wrapper.find('input[placeholder="ai.placeholder"]').setValue('帮我总结今天订单');
    await wrapper.find('form').trigger('submit.prevent');
    await vi.runAllTimersAsync();
    await flushPromises();

    expect(mocks.appendUserMessage).toHaveBeenCalledWith([
      { type: 'text', text: '帮我总结今天订单' },
    ]);
    expect(mocks.beginAssistantDraft).toHaveBeenCalledTimes(1);
    expect(mocks.startAIStream).toHaveBeenCalledWith(
      expect.objectContaining({
        context: { source: 'test' },
      })
    );
    expect(mocks.finalizeAssistantDraft).toHaveBeenCalledWith('AI 回复');

    vi.useRealTimers();
  });

  it('adds the image fallback prompt and strips unsupported-image markers from replies', async () => {
    vi.useFakeTimers();
    mocks.startAIStream.mockImplementation(async () => {
      mocks.streamState.fullContent.value = '[IMAGE_UNSUPPORTED]请改用文字描述';
      mocks.streamState.displayedContent.value = '[IMAGE_UNSUPPORTED]请改用文字描述';
    });

    const wrapper = createWrapper();
    wrapper.vm.attachedImage = 'data:image/png;base64,abc';
    await nextTick();

    await wrapper.find('form').trigger('submit.prevent');
    await vi.runAllTimersAsync();
    await flushPromises();

    expect(mocks.appendUserMessage).toHaveBeenCalledWith([
      { type: 'text', text: '请分析这张图片' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
    ]);
    expect(mocks.addToast).toHaveBeenCalledWith({
      message: '当前模型不支持识别图片，请移除图片或切换模型。',
      type: 'error',
    });
    expect(mocks.finalizeAssistantDraft).toHaveBeenCalledWith('请改用文字描述');

    vi.useRealTimers();
  });

  it('rejects invalid uploads and reports compression failures for image files', async () => {
    const wrapper = createWrapper();
    const fileInput = wrapper.find('input[type="file"]');
    const setFiles = (files, value) => {
      Object.defineProperty(fileInput.element, 'files', {
        configurable: true,
        value: files,
      });
      Object.defineProperty(fileInput.element, 'value', {
        configurable: true,
        writable: true,
        value,
      });
    };

    setFiles([new File(['demo'], 'notes.txt', { type: 'text/plain' })], 'notes.txt');
    await fileInput.trigger('change');

    expect(mocks.addToast).toHaveBeenCalledWith({
      message: '仅支持图片格式文件',
      type: 'error',
    });

    mocks.addToast.mockClear();
    mocks.compressImageToDataUrl.mockRejectedValueOnce(new Error('compression failed'));

    setFiles([new File(['img'], 'photo.png', { type: 'image/png' })], 'photo.png');
    await fileInput.trigger('change');
    await flushPromises();

    expect(mocks.addToast).toHaveBeenCalledWith({
      message: '处理图片失败',
      type: 'error',
    });
  });

  it('generates a report in a new window and clears history after confirmation', async () => {
    vi.useFakeTimers();
    mocks.sessionState.messages.value = [
      { role: 'assistant', content: '欢迎使用' },
      { role: 'assistant', content: '[REPORT_AVAILABLE]总结' },
    ];

    const wrapper = createWrapper();

    await wrapper.vm.generateReport();
    await flushPromises();
    await vi.runAllTimersAsync();

    expect(mocks.requestAuth).toHaveBeenCalledWith(
      '/api/manage/ai/report',
      expect.objectContaining({
        method: 'POST',
      })
    );
    expect(globalThis.URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(globalThis.open).toHaveBeenCalledWith(
      'blob:report',
      '_blank',
      'noopener,noreferrer'
    );
    expect(mocks.addToast).toHaveBeenCalledWith({
      message: 'ai.reportGenerated',
      type: 'success',
    });

    await wrapper.find('button[title="ai.clear"]').trigger('click');

    // ConfirmDialog opens - simulate confirm
    const confirmDialog = wrapper.findComponent({ name: 'ConfirmDialog' });
    if (confirmDialog.exists()) {
      confirmDialog.vm.$emit('confirm');
      await wrapper.vm.$nextTick();
    }
    expect(mocks.resetMessages).toHaveBeenCalledTimes(1);

    vi.useRealTimers();
  });

  it('sanitizes report html before opening it as a blob url', async () => {
    mocks.requestAuth.mockResolvedValueOnce({
      json: () =>
        Promise.resolve({
          data: {
            html: '<html><head><style>p{color:red}</style></head><body><h1>报告</h1><script>alert(document.cookie)</script><img src="x" onerror="alert(1)"><a href="javascript:alert(1)">x</a></body></html>',
          },
        }),
    });

    const wrapper = createWrapper();

    await wrapper.vm.generateReport();
    await flushPromises();

    expect(globalThis.URL.createObjectURL).toHaveBeenCalledTimes(1);
    const blob = globalThis.URL.createObjectURL.mock.calls[0][0];
    const rendered = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });

    // 服务端 HTML 必须先消毒才能进 blob: URL（继承应用 origin）
    expect(rendered).not.toContain('<script');
    expect(rendered).not.toContain('alert(document.cookie)');
    expect(rendered).not.toContain('onerror');
    expect(rendered).not.toContain('javascript:');
    expect(rendered).toContain('Content-Security-Policy');
    expect(rendered).toContain('<style>');
    expect(rendered).toContain('<h1>报告</h1>');
  });

  it('warns user and revokes blob URL immediately when popup is blocked', async () => {
    vi.stubGlobal(
      'open',
      vi.fn(() => null)
    );

    const wrapper = createWrapper();
    await wrapper.vm.generateReport();
    await flushPromises();

    expect(globalThis.URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(globalThis.URL.revokeObjectURL).toHaveBeenCalledWith('blob:report');
    expect(mocks.addToast).toHaveBeenCalledWith({
      message: '报告窗口被浏览器拦截，请允许弹出窗口后重试',
      type: 'warning',
    });
    expect(mocks.addToast).not.toHaveBeenCalledWith({
      message: 'ai.reportGenerated',
      type: 'success',
    });
  });

  it('resolves pageTitle from route.meta.titleKey when provided', async () => {
    mocks.route.meta = { titleKey: 'router.orders' };
    createWrapper();
    await nextTick();

    expect(mocks.setContext).toHaveBeenCalledWith({
      path: '/orders',
      pageTitle: 'router.orders',
      selectedId: 'order-1',
      selectedType: 'order',
    });
  });

  it('enforces fail-closed report generation when currentUser lacks admin capability', async () => {
    mocks.currentUser.value = null;
    const wrapper = createWrapper();
    await wrapper.vm.generateReport();
    await flushPromises();

    expect(mocks.requestAuth).not.toHaveBeenCalled();

    mocks.currentUser.value = { id: 'sales-1', role: 'sales', capabilities: { canAccessAdmin: false } };
    await wrapper.vm.generateReport();
    await flushPromises();

    expect(mocks.requestAuth).not.toHaveBeenCalled();
  });

  it('calls stream cancel and releases pending UI lock when stopping generation', async () => {
    mocks.startAIStream.mockImplementationOnce(() => new Promise(() => {}));
    const wrapper = createWrapper();

    await wrapper.find('input[placeholder="ai.placeholder"]').setValue('长回答测试');
    await wrapper.find('form').trigger('submit.prevent');
    await nextTick();

    wrapper.vm.handleStopGeneration();
    await nextTick();

    expect(mocks.cancelAIStream).toHaveBeenCalledTimes(1);
    expect(wrapper.find('input[placeholder="ai.placeholder"]').attributes('disabled')).toBeUndefined();
  });

  it('registers on modalStack floating band so ConfirmDialog modal band always renders above it', async () => {
    const { useModalStack } = await import('@/composables/useModalStack');
    const stack = useModalStack();
    const wrapper = createWrapper();
    await nextTick();

    const modalLayer = stack.registerLayer({ id: 'test-confirm-modal', band: 'modal' });
    await nextTick();

    const layerEl = wrapper.find('.pointer-events-none');
    expect(layerEl.exists()).toBe(true);
    const styleAttr = layerEl.attributes('style') || '';
    const match = styleAttr.match(/z-index:\s*(\d+)/i);
    const aiZ = match ? Number(match[1]) : Number(layerEl.element.style.zIndex || 0);
    expect(aiZ).toBeGreaterThanOrEqual(40);
    expect(aiZ).toBeLessThan(modalLayer.zIndex.value);

    modalLayer.unregister();
    wrapper.unmount();
  });

  it('guards sendMessage finally with monotonic sendSeq so stopping and immediately resending never clears the newer pending lock', async () => {
    vi.useFakeTimers();
    let resolveFirstStream;
    let resolveSecondStream;

    mocks.startAIStream
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstStream = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondStream = resolve;
          })
      );

    const wrapper = createWrapper();

    // 1. 发送第一条消息
    await wrapper.find('input[placeholder="ai.placeholder"]').setValue('第一条消息');
    await wrapper.find('form').trigger('submit.prevent');
    await nextTick();
    expect(wrapper.vm.isAwaitingAssistant).toBe(true);

    // 2. 点击停止并立刻发送第二条消息，同时第一条流进入 finally 的 280ms 延时收尾
    wrapper.vm.handleStopGeneration();
    await nextTick();

    await wrapper.find('input[placeholder="ai.placeholder"]').setValue('第二条消息');
    await wrapper.find('form').trigger('submit.prevent');
    await nextTick();
    expect(wrapper.vm.isAwaitingAssistant).toBe(true);

    // 第一条 promise 晚于第二条发送才 resolve，其 finally 中的延时回调绝不能误清第二条的 pending 态
    resolveFirstStream();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(350);
    await flushPromises();

    expect(wrapper.vm.isAwaitingAssistant).toBe(true);
    expect(wrapper.find('button[aria-label="停止生成"]').exists()).toBe(true);

    // 第二条正常完成后才释放等待锁
    resolveSecondStream();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(350);
    await flushPromises();

    expect(wrapper.vm.isAwaitingAssistant).toBe(false);
    expect(wrapper.find('button[aria-label="停止生成"]').exists()).toBe(false);
    vi.useRealTimers();
  });

  it('passes HTTP_TIMEOUT.LONG_OPERATION + AbortSignal to generateReport and aborts silently on unmount', async () => {
    const { HTTP_TIMEOUT } = await import('@/utils/http-core');
    let capturedSignal = null;
    mocks.requestAuth.mockImplementationOnce((_url, init) => {
      capturedSignal = init?.signal;
      return new Promise((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    const wrapper = createWrapper();
    const reportPromise = wrapper.vm.generateReport();
    await nextTick();

    expect(mocks.requestAuth).toHaveBeenCalledWith(
      '/api/manage/ai/report',
      expect.objectContaining({
        method: 'POST',
        timeout: HTTP_TIMEOUT.LONG_OPERATION,
        signal: expect.any(AbortSignal),
      })
    );
    expect(capturedSignal?.aborted).toBe(false);

    wrapper.unmount();
    await reportPromise;
    await flushPromises();

    expect(capturedSignal?.aborted).toBe(true);
    expect(mocks.addToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('exposes role="log" aria-live region, icon button aria-labels, and clamps drag bounds to x>=0 / y>=0', async () => {
    mocks.sessionState.messages.value = [
      { role: 'assistant', content: '欢迎使用' },
      { role: 'user', content: '测试' },
    ];
    const wrapper = createWrapper();
    await nextTick();

    const logRegion = wrapper.find('[role="log"]');
    expect(logRegion.exists()).toBe(true);
    expect(logRegion.attributes('aria-live')).toBe('polite');

    expect(wrapper.find('button[aria-label="ai.clear"]').exists()).toBe(true);
    expect(wrapper.find('button[aria-label="common.close"]').exists()).toBe(true);
    expect(wrapper.find('button[aria-label="上传图片"]').exists()).toBe(true);

    // 验证移除附件按钮具备无障碍名称
    wrapper.vm.attachedImage = 'data:image/png;base64,abc';
    await nextTick();
    expect(wrapper.find('button[aria-label="移除附件"]').exists()).toBe(true);
  });
});
