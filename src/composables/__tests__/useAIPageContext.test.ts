import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { useAIPageContext } from '../useAIPageContext';

const aiMock = vi.hoisted(() => ({
  context: null as { value: Record<string, unknown> } | null,
  setContext: vi.fn(),
}));

const sharedContext: { value: Record<string, unknown> } = {
  value: { path: '', pageTitle: '', selectedId: null, selectedType: null },
};

vi.mock('@/composables/useAI', () => ({
  useAI: () => ({
    context: sharedContext,
    setContext: aiMock.setContext,
  }),
}));

describe('useAIPageContext', () => {
  beforeEach(() => {
    sharedContext.value = { path: '', pageTitle: '', selectedId: null, selectedType: null };
    aiMock.context = sharedContext;
    aiMock.setContext.mockImplementation((patch) => {
      sharedContext.value = { ...sharedContext.value, ...patch };
    });
  });

  it('写入页面与选中实体上下文，并在切换失活且仍归属本页时清理选中态', async () => {
    const selectedId = ref<string | null>('st-1');
    const selectedType = ref<string | null>('stocktake');
    const Comp = defineComponent({
      setup() {
        useAIPageContext({
          path: '/admin/stocktakes',
          pageTitle: '库存盘点',
          selectedId: () => selectedId.value,
          selectedType: () => selectedType.value,
        });
        return () => null;
      },
    });

    const wrapper = mount(Comp);
    await nextTick();
    expect(aiMock.context!.value).toMatchObject({
      path: '/admin/stocktakes',
      selectedId: 'st-1',
      selectedType: 'stocktake',
    });

    selectedId.value = 'st-2';
    await nextTick();
    expect(aiMock.context!.value.selectedId).toBe('st-2');

    wrapper.unmount();
    await nextTick();
    expect(aiMock.context!.value.selectedId).toBeNull();
    expect(aiMock.context!.value.selectedType).toBeNull();
  });

  it('失活时若全局上下文已被其他页面占用则不误清他人上下文', async () => {
    const Comp = defineComponent({
      setup() {
        useAIPageContext({
          path: '/admin/stores',
          pageTitle: '门店管理',
          selectedId: 'store-1',
          selectedType: 'store',
        });
        return () => null;
      },
    });

    const wrapper = mount(Comp);
    await nextTick();
    expect(aiMock.context!.value.selectedId).toBe('store-1');

    // 模拟其他来源将全局选中态切到新实体
    aiMock.context!.value = {
      ...aiMock.context!.value,
      selectedId: 'order-99',
      selectedType: 'order',
    };
    wrapper.unmount();
    await nextTick();
    expect(aiMock.context!.value.selectedId).toBe('order-99');
    expect(aiMock.context!.value.selectedType).toBe('order');
  });
});
