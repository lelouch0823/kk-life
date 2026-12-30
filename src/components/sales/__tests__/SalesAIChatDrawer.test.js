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
});
