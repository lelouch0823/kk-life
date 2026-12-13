import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import SearchInput from '../SearchInput.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key, fallback) => fallback || key }),
}));

describe('SearchInput IME composition guard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not fire debounced search or Enter search during IME composition and triggers cleanly on compositionend', async () => {
    const wrapper = mount(SearchInput, {
      props: {
        modelValue: '',
        debounce: 200,
      },
      global: {
        stubs: { AppIcon: true },
      },
    });

    const input = wrapper.get('input');

    await input.trigger('compositionstart');
    input.element.value = 'zhensi';
    await input.trigger('input');
    await input.trigger('keydown', { key: 'Enter' });

    vi.advanceTimersByTime(300);
    expect(wrapper.emitted('search')).toBeUndefined();

    input.element.value = '真丝';
    await input.trigger('compositionend');

    vi.advanceTimersByTime(200);
    expect(wrapper.emitted('search')).toEqual([['真丝']]);
  });

  it('emits submit without duplicating search on Enter when submit listener is present', async () => {
    const onSearch = vi.fn();
    const onSubmit = vi.fn();
    const onClear = vi.fn();

    const wrapper = mount(SearchInput, {
      props: {
        modelValue: 'silk',
        debounce: 200,
        onSearch,
        onSubmit,
        onClear,
      },
      global: {
        stubs: { AppIcon: true },
      },
    });

    await wrapper.get('input').trigger('keydown', { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSearch).not.toHaveBeenCalled();

    await wrapper.get('button').trigger('click');
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onSearch).not.toHaveBeenCalled();
  });

  it('keeps data-testid on the root wrapper while forwarding input attributes to the native input', () => {
    const wrapper = mount(SearchInput, {
      props: { modelValue: '' },
      attrs: {
        'data-testid': 'filter-drawer-search',
        maxlength: '40',
        name: 'keyword',
      },
      global: {
        stubs: { AppIcon: true },
      },
    });

    expect(wrapper.attributes('data-testid')).toBe('filter-drawer-search');
    const nativeInput = wrapper.element.querySelector('input');
    expect(nativeInput).not.toBeNull();
    expect(nativeInput.getAttribute('data-testid')).toBeNull();
    expect(nativeInput.getAttribute('maxlength')).toBe('40');
    expect(nativeInput.getAttribute('name')).toBe('keyword');
  });
});
