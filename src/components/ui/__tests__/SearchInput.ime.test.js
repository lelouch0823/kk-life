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
});
