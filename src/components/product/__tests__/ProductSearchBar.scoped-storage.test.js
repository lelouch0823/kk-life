import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import ProductSearchBar from '../ProductSearchBar.vue';
import { runSessionCleanup } from '@/utils/session-cleanup';

const mocks = vi.hoisted(() => ({
  user: null,
  suggestProducts: vi.fn(),
}));

vi.mock('@/composables/useAuth', async () => {
  const { ref: vueRef } = await import('vue');
  const user = vueRef({ id: 'admin-42' });
  mocks.user = user;
  return {
    useAuth: () => ({
      user,
      currentUser: user,
    }),
  };
});

vi.mock('@/composables/useProducts', () => ({
  useProducts: () => ({
    suggestProducts: mocks.suggestProducts,
  }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => (typeof fallback === 'string' ? fallback : key),
  }),
}));

describe('ProductSearchBar scoped storage and logout cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mocks.user.value = { id: 'admin-42' };
    mocks.suggestProducts.mockResolvedValue({ success: true, data: { suggestions: [], discovery: { hotKeywords: [] } } });
  });

  function createWrapper() {
    return mount(ProductSearchBar, {
      props: {
        modelValue: '',
      },
      global: {
        stubs: {
          AppIcon: true,
        },
      },
    });
  }

  it('persists recent searches under account-scoped key and purges both memory and localStorage on runSessionCleanup()', async () => {
    // 预置旧版无作用域键，验证平滑迁移
    localStorage.setItem('kk_admin_product_recent_searches', JSON.stringify(['旧历史词']));

    const wrapper = createWrapper();
    await flushPromises();

    // 提交新搜索词，应写入按账号隔离的键名
    const input = wrapper.get('input');
    await input.setValue('冬季羊绒大衣');
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    const scopedKey = 'kk_admin_product_recent_searches:admin-42';
    expect(JSON.parse(localStorage.getItem(scopedKey) || '[]')).toContain('冬季羊绒大衣');
    expect(wrapper.vm.recentSearches).toContain('冬季羊绒大衣');

    // 触发登出/401 会话清理：内存与持久化存储必须彻底清空
    runSessionCleanup();
    await flushPromises();

    expect(wrapper.vm.recentSearches).toEqual([]);
    expect(localStorage.getItem(scopedKey)).toBeNull();
    expect(localStorage.getItem('kk_admin_product_recent_searches')).toBeNull();
    wrapper.unmount();
  });
});
