import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import AsyncStatePanel from '../AsyncStatePanel.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key) => {
      const map = {
        'common.loading': '加载中',
        'common.retry': '重试',
        'common.loadFailed': '加载失败',
        'common.noData': '暂无数据',
        'common.networkError': '网络异常',
      };
      return map[key] || key;
    },
  }),
}));

describe('AsyncStatePanel state semantics', () => {
  it('renders common.noData instead of common.loadFailed when state is empty without title', () => {
    const wrapper = mount(AsyncStatePanel, {
      props: { state: 'empty' },
    });

    const emptyEl = wrapper.get('[data-testid="async-empty"]');
    expect(emptyEl.text()).toContain('暂无数据');
    expect(emptyEl.text()).not.toContain('加载失败');
  });

  it('renders common.loadFailed with alert semantics and emits retry when state is error', async () => {
    const wrapper = mount(AsyncStatePanel, {
      props: { state: 'error', error: '服务暂时不可用' },
    });

    const errEl = wrapper.get('[data-testid="async-error"]');
    expect(errEl.attributes('role')).toBe('alert');
    expect(errEl.text()).toContain('加载失败');
    expect(errEl.text()).toContain('服务暂时不可用');

    await wrapper.get('[data-testid="retry-action"]').trigger('click');
    expect(wrapper.emitted('retry')).toHaveLength(1);
  });
});
