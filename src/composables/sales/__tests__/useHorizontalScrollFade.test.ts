import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { vScrollFadeX } from '../useHorizontalScrollFade';

describe('vScrollFadeX', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('toggles left/right scroll fade data attributes with leading+trailing rAF throttling and cleans up on unmount', () => {
    const Comp = defineComponent({
      directives: { scrollFadeX: vScrollFadeX },
      template: '<div v-scroll-fade-x class="scroller">items</div>',
    });

    const wrapper = mount(Comp);
    const el = wrapper.element as HTMLElement;

    let scrollLeft = 0;
    Object.defineProperty(el, 'clientWidth', { value: 300, configurable: true });
    Object.defineProperty(el, 'scrollWidth', { value: 600, configurable: true });
    Object.defineProperty(el, 'scrollLeft', {
      get: () => scrollLeft,
      set: (val: number) => {
        scrollLeft = val;
      },
      configurable: true,
    });

    // 首次滚动立即执行 leading 帧计算：位于最左端，仅右侧有更多内容
    el.dispatchEvent(new Event('scroll'));
    expect(el.dataset.scrollMoreLeft).toBeUndefined();
    expect(el.dataset.scrollMoreRight).toBe('true');

    // 同帧内高频触发应合并至下一帧 trailing 执行，避免同步重排抖动
    scrollLeft = 120;
    el.dispatchEvent(new Event('scroll'));
    expect(el.dataset.scrollMoreLeft).toBeUndefined();

    vi.advanceTimersToNextFrame();
    expect(el.dataset.scrollMoreLeft).toBe('true');
    expect(el.dataset.scrollMoreRight).toBe('true');

    // 下一帧再次滚动至最右端：leading 帧立即响应，仅左侧有更多内容
    scrollLeft = 300;
    el.dispatchEvent(new Event('scroll'));
    expect(el.dataset.scrollMoreLeft).toBe('true');
    expect(el.dataset.scrollMoreRight).toBeUndefined();

    // 卸载时清理 data 属性
    wrapper.unmount();
    expect(el.dataset.scrollMoreLeft).toBeUndefined();
    expect(el.dataset.scrollMoreRight).toBeUndefined();
  });

  it('normalizes modern browser negative scrollLeft in RTL direction', () => {
    const origGetComputedStyle = window.getComputedStyle;
    vi.spyOn(window, 'getComputedStyle').mockImplementation((target, pseudo) => {
      const style = origGetComputedStyle(target, pseudo);
      return new Proxy(style, {
        get(obj, prop) {
          if (prop === 'direction') return 'rtl';
          const value = Reflect.get(obj, prop);
          return typeof value === 'function' ? value.bind(obj) : value;
        },
      });
    });

    const Comp = defineComponent({
      directives: { scrollFadeX: vScrollFadeX },
      template: '<div v-scroll-fade-x dir="rtl" class="scroller">items</div>',
    });

    const wrapper = mount(Comp);
    const el = wrapper.element as HTMLElement;

    let scrollLeft = 0;
    Object.defineProperty(el, 'clientWidth', { value: 300, configurable: true });
    Object.defineProperty(el, 'scrollWidth', { value: 600, configurable: true });
    Object.defineProperty(el, 'scrollLeft', {
      get: () => scrollLeft,
      set: (val: number) => {
        scrollLeft = val;
      },
      configurable: true,
    });

    // RTL 初始 scrollLeft = 0（位于视觉最右端），视觉左侧有更多内容，右侧无
    el.dispatchEvent(new Event('scroll'));
    expect(el.dataset.scrollMoreLeft).toBe('true');
    expect(el.dataset.scrollMoreRight).toBeUndefined();

    vi.advanceTimersToNextFrame();
    // RTL 向左滚动到最左端 scrollLeft = -300：仅视觉右侧有更多内容
    scrollLeft = -300;
    el.dispatchEvent(new Event('scroll'));
    expect(el.dataset.scrollMoreLeft).toBeUndefined();
    expect(el.dataset.scrollMoreRight).toBe('true');

    wrapper.unmount();
  });
});
