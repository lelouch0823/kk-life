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

  it('applies hysteresis near threshold and supports dynamic enabled toggling', async () => {
    const { ref } = await import('vue');
    const enabled = ref(true);
    const removeSpy = vi.spyOn(window, 'removeEventListener');

    const Comp = defineComponent({
      setup() {
        return useSalesScrollChrome({ stuckThreshold: 12, stuckHysteresis: 6, enabled });
      },
      template: '<div :data-stuck="isScrolled" />',
    });

    const wrapper = mount(Comp);
    Object.defineProperty(window, 'scrollY', { value: 20, writable: true, configurable: true });
    window.dispatchEvent(new Event('scroll'));
    expect(wrapper.vm.isScrolled).toBe(true);

    // 滞回区间内（6 < y <= 12）不抖动回落
    Object.defineProperty(window, 'scrollY', { value: 9, writable: true, configurable: true });
    window.dispatchEvent(new Event('scroll'));
    expect(wrapper.vm.isScrolled).toBe(true);

    // 滚回滞回下限以下（<= 6）才恢复 false
    Object.defineProperty(window, 'scrollY', { value: 5, writable: true, configurable: true });
    window.dispatchEvent(new Event('scroll'));
    expect(wrapper.vm.isScrolled).toBe(false);

    // 禁用后立即卸载监听并复位状态
    Object.defineProperty(window, 'scrollY', { value: 50, writable: true, configurable: true });
    window.dispatchEvent(new Event('scroll'));
    expect(wrapper.vm.isScrolled).toBe(true);

    enabled.value = false;
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.isScrolled).toBe(false);
    expect(removeSpy).toHaveBeenCalledWith('scroll', expect.any(Function));

    wrapper.unmount();
  });
});
