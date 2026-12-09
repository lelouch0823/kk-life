import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { useSalesScrollChrome } from '../useSalesScrollChrome';

describe('useSalesScrollChrome', () => {
  const originalRaf = window.requestAnimationFrame;
  const originalCancelRaf = window.cancelAnimationFrame;

  beforeEach(() => {
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn();
    Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });
  });

  afterEach(() => {
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
  });

  it('tracks stuck and heroCollapsed thresholds and cleans up scroll listener on unmount', () => {
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const Comp = defineComponent({
      setup() {
        return useSalesScrollChrome({ stuckThreshold: 12, heroThreshold: 200 });
      },
      template: '<div :data-stuck="isScrolled" :data-hero="heroCollapsed" />',
    });

    const wrapper = mount(Comp);
    expect(wrapper.attributes('data-stuck')).toBe('false');
    expect(wrapper.attributes('data-hero')).toBe('false');

    Object.defineProperty(window, 'scrollY', { value: 40, writable: true, configurable: true });
    window.dispatchEvent(new Event('scroll'));
    expect(wrapper.vm.isScrolled).toBe(true);
    expect(wrapper.vm.heroCollapsed).toBe(false);

    Object.defineProperty(window, 'scrollY', { value: 260, writable: true, configurable: true });
    window.dispatchEvent(new Event('scroll'));
    expect(wrapper.vm.isScrolled).toBe(true);
    expect(wrapper.vm.heroCollapsed).toBe(true);

    wrapper.unmount();
    expect(removeSpy).toHaveBeenCalledWith('scroll', expect.any(Function));
  });
});
