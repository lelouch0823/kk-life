import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import OrderFilters from '../OrderFilters.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => (typeof fallback === 'string' ? fallback : key),
  }),
}));

vi.mock('@/composables/useMobileDetect', async () => {
  const { ref } = await import('vue');
  return {
    useMobileDetect: () => ({ isMobile: ref(false) }),
  };
});

function mountFilters(filters = {}) {
  return mount(OrderFilters, {
    props: {
      filters: {
        salesperson: '',
        status: '',
        procurementStatus: '',
        deliveryStatus: '',
        search: '',
        ...filters,
      },
      salespersons: [],
      statuses: ['pending', 'confirmed'],
      procurementStatuses: [],
      deliveryStatuses: [],
    },
    global: {
      stubs: {
        AppFilterBar: { template: '<div><slot name="actions" /><slot name="filters" /></div>' },
        Select: { template: '<div class="select-stub" />' },
        AppButton: {
          emits: ['click'],
          template: '<button type="button" v-bind="$attrs" @click="$emit(\'click\', $event)"><slot /><slot name="icon-left" /></button>',
        },
        AppIcon: { template: '<span />' },
      },
    },
  });
}

describe('OrderFilters search dedupe and a11y', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces typing through SearchInput and emits update:filters only once without extra search emit', async () => {
    const wrapper = mountFilters();
    const input = wrapper.find('input[type="search"]');

    await input.setValue('ORD');
    await input.setValue('ORD-100');
    expect(wrapper.emitted('update:filters')).toBeUndefined();
    expect(wrapper.emitted('search')).toBeUndefined();

    vi.advanceTimersByTime(350);
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted('update:filters')).toHaveLength(1);
    expect(wrapper.emitted('update:filters')[0][0].search).toBe('ORD-100');
    expect(wrapper.emitted('search')).toBeUndefined();
  });

  it('cancels debounce timer on Enter and emits only update:filters once when query changed', async () => {
    const wrapper = mountFilters();
    const input = wrapper.find('input[type="search"]');

    await input.setValue('ORD-200');
    await input.trigger('keydown', { key: 'Enter' });
    vi.advanceTimersByTime(500);
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted('update:filters')).toHaveLength(1);
    expect(wrapper.emitted('update:filters')[0][0].search).toBe('ORD-200');
    expect(wrapper.emitted('search')).toBeUndefined();
  });

  it('emits search once when pressing Enter without changing current filters.search', async () => {
    const wrapper = mountFilters({ search: 'ORD-300' });
    const input = wrapper.find('input[type="search"]');

    await input.trigger('keydown', { key: 'Enter' });

    expect(wrapper.emitted('update:filters')).toBeUndefined();
    expect(wrapper.emitted('search')).toHaveLength(1);
  });

  it('clears search with a single update:filters emission and no duplicate search emission', async () => {
    const wrapper = mountFilters({ search: 'ORD-400' });
    const clearButton = wrapper.find('button[aria-label="清除搜索"]');
    expect(clearButton.exists()).toBe(true);

    await clearButton.trigger('click');
    vi.advanceTimersByTime(500);
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted('update:filters')).toHaveLength(1);
    expect(wrapper.emitted('update:filters')[0][0].search).toBe('');
    expect(wrapper.emitted('search')).toBeUndefined();
  });
});
