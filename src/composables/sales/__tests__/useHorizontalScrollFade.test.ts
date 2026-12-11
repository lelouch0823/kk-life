import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { vScrollFadeX } from '../useHorizontalScrollFade';

describe('vScrollFadeX', () => {
  it('toggles left/right scroll fade data attributes based on horizontal scroll position and cleans up on unmount', () => {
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

    // 初始位于最左端：仅右侧有更多内容
    el.dispatchEvent(new Event('scroll'));
    expect(el.dataset.scrollMoreLeft).toBeUndefined();
    expect(el.dataset.scrollMoreRight).toBe('true');

    // 滚动到中间：左右两侧均有更多内容
    scrollLeft = 120;
    el.dispatchEvent(new Event('scroll'));
    expect(el.dataset.scrollMoreLeft).toBe('true');
    expect(el.dataset.scrollMoreRight).toBe('true');

    // 滚动到最右端：仅左侧有更多内容
    scrollLeft = 300;
    el.dispatchEvent(new Event('scroll'));
    expect(el.dataset.scrollMoreLeft).toBe('true');
    expect(el.dataset.scrollMoreRight).toBeUndefined();

    // 卸载时清理 data 属性
    wrapper.unmount();
    expect(el.dataset.scrollMoreLeft).toBeUndefined();
    expect(el.dataset.scrollMoreRight).toBeUndefined();
  });
});
