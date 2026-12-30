/**
 * S4 SalesAIChatDrawer 交互测试（真实 useAIStream + 自定义销售端点 + 真实 useAIChatSession）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import SalesAIChatDrawer from '../SalesAIChatDrawer.vue';
import FilePickerTrigger from '@/components/ui/FilePickerTrigger.vue';

const mocks = vi.hoisted(() => ({
  requestAuth: vi.fn(),
  routerPush: vi.fn(),
  addToast: vi.fn(),
  compressImage: vi.fn(),
}));

let mockRoute = { path: '/sales', params: {}, query: {} };

vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
  useRouter: () => ({ push: mocks.routerPush, replace: vi.fn() }),
}));
vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({ requestAuth: mocks.requestAuth }),
}));
vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));
vi.mock('@/composables/useFocusTrap', () => ({
  useFocusTrap: vi.fn(),
}));
vi.mock('@/composables/useModalStack', () => ({
  useModalStack: () => ({
    generateModalId: () => 'test-ai-modal',
    register: vi.fn(),
    unregister: vi.fn(),
    getZIndex: () => 1200,
    isTopLayer: () => true,
  }),
}));
vi.mock('@/composables/useImageCompression', () => ({
  useImageCompression: () => ({ compressImageToDataUrl: mocks.compressImage }),
}));

function sseResponse(events) {
  const encoder = new TextEncoder();
  const payload = events
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e.data || {})}\n\n`)
    .join('');
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    }),
    { status: 200 }
  );
}

const mountDrawer = (props = { open: true }) =>
  mount(SalesAIChatDrawer, {
    props,
    global: {
      stubs: {
        Teleport: true,
        teleport: true,
        AppIcon: true,
      },
    },
  });

describe('SalesAIChatDrawer', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mockRoute = { path: '/sales', params: {}, query: {} };
    mocks.compressImage.mockResolvedValue({ dataUrl: 'data:image/jpeg;base64,COMPRESSED' });
  });

  it('初始挂载独立 storageKey 欢迎语与首页 3 个快捷提问芯片', () => {
    const wrapper = mountDrawer();
    expect(wrapper.find('[data-testid="sales-ai-drawer-panel"]').exists()).toBe(true);
    const chips = wrapper.findAll('[data-testid="sales-ai-suggestion-chip"]');
    expect(chips.map((c) => c.text())).toEqual([
      'sales.ai.suggestions.findBlackCashmere',
      'sales.ai.suggestions.myArrivedOrders',
      'sales.ai.suggestions.myMonthOrders',
    ]);
    // 独立 storageKey：绝不与管理端 ai-chat-messages-v2 混用
    expect(localStorage.getItem('ai-chat-messages-v2')).toBeNull();
  });

  it('按页面上下文（商品详情/订单详情）切换快捷提问芯片', async () => {
    mockRoute = { path: '/sales/products/p-100', params: { id: 'p-100' }, query: {} };
    const pWrapper = mountDrawer();
    const pChips = pWrapper
      .findAll('[data-testid="sales-ai-suggestion-chip"]')
      .map((c) => c.text());
    expect(pChips).toEqual([
      'sales.ai.suggestions.productSizes',
      'sales.ai.suggestions.productNearbyStock',
    ]);

    mockRoute = { path: '/sales/orders/o-100', params: { id: 'o-100' }, query: {} };
    const oWrapper = mountDrawer();
    const oChips = oWrapper
      .findAll('[data-testid="sales-ai-suggestion-chip"]')
      .map((c) => c.text());
    expect(oChips).toEqual([
      'sales.ai.suggestions.orderLogistics',
      'sales.ai.suggestions.orderTimeline',
    ]);
  });

  it('文本发送走自定义 /api/sales/ai/stream 端点，实体标记不裸露并渲染可跳转商品/订单胶囊', async () => {
    mocks.requestAuth.mockResolvedValueOnce(
      sseResponse([
        { type: 'tool_call', data: { name: 'salesSearchProducts' } },
        {
          type: 'text_delta',
          data: {
            content:
              '找到这款 [[product:prod-1|黑色羊绒大衣]]，另外你的订单 [[order:ord-9|ORD-2026-001]] 已到货。',
          },
        },
        { type: 'tool_result', data: { name: 'salesSearchProducts' } },
        { type: 'done', data: {} },
      ])
    );

    const wrapper = mountDrawer();
    await wrapper.find('textarea').setValue('找黑色大衣');
    await wrapper.find('[data-testid="sales-ai-send-btn"]').trigger('click');
    await flushPromises();

    expect(mocks.requestAuth).toHaveBeenCalledTimes(1);
    expect(mocks.requestAuth.mock.calls[0][0]).toBe('/api/sales/ai/stream');
    const reqBody = JSON.parse(mocks.requestAuth.mock.calls[0][1].body);
    expect(reqBody.messages.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'text', text: '找黑色大衣' }],
    });

    // 实体标记剥离，不裸露 [[product:...
    expect(wrapper.html()).not.toContain('[[product:');
    const entityChips = wrapper.findAll('[data-testid="sales-ai-entity-chip"]');
    expect(entityChips).toHaveLength(2);
    expect(entityChips[0].attributes('data-entity-type')).toBe('product');
    expect(entityChips[0].text()).toContain('黑色羊绒大衣');

    // 点击商品胶囊：关闭抽屉并跳转 /sales/products/prod-1
    await entityChips[0].trigger('click');
    expect(wrapper.emitted('update:open').at(-1)).toEqual([false]);
    expect(mocks.routerPush).toHaveBeenCalledWith('/sales/products/prod-1');

    // 会话持久化写入独立 storageKey
    const persisted = JSON.parse(localStorage.getItem('sales-ai-chat-messages-v1'));
    expect(Array.isArray(persisted) && persisted.length >= 2).toBe(true);
    expect(localStorage.getItem('ai-chat-messages-v2')).toBeNull();
  });

  it('订单实体胶囊跳转到 /sales/orders/:id', async () => {
    mocks.requestAuth.mockResolvedValueOnce(
      sseResponse([
        { type: 'text_delta', data: { content: '查到了：[[order:ord-42|ORD-0042]] 运输中' } },
        { type: 'done', data: {} },
      ])
    );
    const wrapper = mountDrawer();
    await wrapper.find('textarea').setValue('这笔单物流呢');
    await wrapper.find('[data-testid="sales-ai-send-btn"]').trigger('click');
    await flushPromises();

    const orderChip = wrapper.find('[data-entity-type="order"]');
    expect(orderChip.exists()).toBe(true);
    await orderChip.trigger('click');
    expect(mocks.routerPush).toHaveBeenCalledWith('/sales/orders/ord-42');
  });

  it('发图上传复用图片压缩并在请求中携带 image_url，同时将当前路由上下文传给后端', async () => {
    mocks.requestAuth.mockResolvedValueOnce(
      sseResponse([
        { type: 'tool_call', data: { name: 'salesVisualSearchProducts' } },
        { type: 'text_delta', data: { content: '正在为你检索相似款' } },
        { type: 'done', data: {} },
      ])
    );

    mockRoute = { path: '/sales/products/p-777', params: { id: 'p-777' }, query: {} };
    const wrapper = mountDrawer();
    const file = new File(['fake'], 'look.jpg', { type: 'image/jpeg' });
    wrapper.findComponent(FilePickerTrigger).vm.$emit('select', file);
    await flushPromises();

    expect(mocks.compressImage).toHaveBeenCalledWith(file);
    expect(wrapper.find('[data-testid="sales-ai-attached-preview"]').exists()).toBe(true);

    await wrapper.find('textarea').setValue('找同款');
    await wrapper.find('[data-testid="sales-ai-send-btn"]').trigger('click');
    await flushPromises();

    const reqBody = JSON.parse(mocks.requestAuth.mock.calls[0][1].body);
    const lastUser = reqBody.messages.at(-1);
    const imagePart = lastUser.content.find((p) => p.type === 'image_url');
    expect(imagePart.image_url.url).toBe('data:image/jpeg;base64,COMPRESSED');
    expect(reqBody.context).toMatchObject({
      path: '/sales/products/p-777',
      selectedId: 'p-777',
      selectedType: 'product',
    });
  });

  it('点击上下文快捷芯片直接发送对应问题', async () => {
    mocks.requestAuth.mockResolvedValueOnce(
      sseResponse([
        { type: 'text_delta', data: { content: '好的，为你查找' } },
        { type: 'done', data: {} },
      ])
    );
    const wrapper = mountDrawer();
    const firstChip = wrapper.findAll('[data-testid="sales-ai-suggestion-chip"]')[0];
    await firstChip.trigger('click');
    await flushPromises();

    const reqBody = JSON.parse(mocks.requestAuth.mock.calls[0][1].body);
    expect(reqBody.messages.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'sales.ai.suggestions.findBlackCashmere' }],
    });
  });

  it('H3: 流式生成中「停止生成」按钮不处于 disabled，点击后中止流并恢复发送态', async () => {
    const encoder = new TextEncoder();
    let controllerRef = null;
    let fetchSignal = null;
    // 挂起流：只推送一条增量内容，保持连接不关闭，直到外部 cancel/abort
    const hangingResponse = new Response(
      new ReadableStream({
        start(controller) {
          controllerRef = controller;
          controller.enqueue(
            encoder.encode('event: text_delta\ndata: {"content":"已为你找到"}\n\n')
          );
        },
      }),
      { status: 200 }
    );
    mocks.requestAuth.mockImplementationOnce(async (_url, init) => {
      fetchSignal = init?.signal || null;
      return hangingResponse;
    });

    const wrapper = mountDrawer();
    const sendBtn = () => wrapper.find('[data-testid="sales-ai-send-btn"]');

    // 空闲且无输入时：发送按钮禁用
    expect(sendBtn().attributes('disabled')).toBeDefined();

    await wrapper.find('textarea').setValue('找黑色大衣');
    expect(sendBtn().attributes('disabled')).toBeUndefined();
    expect(sendBtn().attributes('aria-label')).toBe('sales.ai.send');

    // 点击发送，进入流式生成状态
    await sendBtn().trigger('click');
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await flushPromises();

    expect(mocks.requestAuth).toHaveBeenCalledTimes(1);
    expect(fetchSignal).toBeTruthy();

    // 关键断言：流式生成中按钮绝不 disabled，aria-label 切换为停止生成
    expect(sendBtn().attributes('disabled')).toBeUndefined();
    expect(sendBtn().attributes('aria-label')).toBe('sales.ai.stop');

    // 点击停止生成
    await sendBtn().trigger('click');
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await flushPromises();

    expect(fetchSignal.aborted).toBe(true);
    expect(controllerRef).toBeTruthy();

    // 恢复发送态：按钮回到发送图标语义，不残留悬挂 loading 草稿（思考提示消失）
    expect(sendBtn().attributes('aria-label')).toBe('sales.ai.send');
    expect(wrapper.text()).not.toContain('sales.ai.toolRunning');

    await wrapper.find('textarea').setValue('');
    expect(sendBtn().attributes('disabled')).toBeDefined();

    // 中止后第二次发送可完整走通流式闭环并收到助手回复
    mocks.requestAuth.mockResolvedValueOnce(
      sseResponse([
        { type: 'text_delta', data: { content: '第二轮完整回答已送达' } },
        { type: 'done', data: {} },
      ])
    );
    await wrapper.find('textarea').setValue('继续查找');
    expect(sendBtn().attributes('disabled')).toBeUndefined();
    await sendBtn().trigger('click');
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await flushPromises();

    expect(mocks.requestAuth).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain('第二轮完整回答已送达');

    wrapper.unmount();
  });
});
