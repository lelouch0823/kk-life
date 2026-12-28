import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { useAnchoredFloating } from '../useAnchoredFloating';

describe('useAnchoredFloating', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('attaches zero window scroll/resize listeners while closed and detaches cleanly on close', async () => {
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');

    const isOpen = ref(false);
    const Host = defineComponent({
      setup() {
        const referenceRef = ref<HTMLElement | null>(null);
        const floatingRef = ref<HTMLElement | null>(null);
        const { floatingStyle } = useAnchoredFloating({
          referenceRef,
          floatingRef,
          isOpen,
        });
        return { referenceRef, floatingRef, floatingStyle };
      },
      template: '<div ref="referenceRef"></div><div ref="floatingRef" :style="floatingStyle"></div>',
    });

    const wrapper = mount(Host);
    await nextTick();
    expect(addSpy).not.toHaveBeenCalled();

    isOpen.value = true;
    await nextTick();
    await nextTick();
    expect(addSpy).toHaveBeenCalledWith('scroll', expect.any(Function), {
      capture: true,
      passive: true,
    });
    expect(addSpy).toHaveBeenCalledWith('resize', expect.any(Function), { passive: true });

    isOpen.value = false;
    await nextTick();
    expect(removeSpy).toHaveBeenCalledWith('scroll', expect.any(Function), { capture: true });
    expect(removeSpy).toHaveBeenCalledWith('resize', expect.any(Function));

    wrapper.unmount();
  });

  it('flips to top when space below is insufficient and clamps within viewport bounds', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 375, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });

    const isOpen = ref(false);
    let exposedCoords: ReturnType<typeof useAnchoredFloating>['coords'] | null = null;

    const Host = defineComponent({
      setup() {
        const referenceRef = ref<HTMLElement | null>(null);
        const floatingRef = ref<HTMLElement | null>(null);
        const { coords, update } = useAnchoredFloating({
          referenceRef,
          floatingRef,
          isOpen,
          placement: 'bottom-start',
          fixedWidth: 240,
          estimatedHeight: 220,
        });
        exposedCoords = coords;
        return { referenceRef, floatingRef, update };
      },
      template: '<div ref="referenceRef"></div><div ref="floatingRef"></div>',
    });

    const wrapper = mount(Host);
    const refEl = wrapper.findAll('div')[0].element;
    vi.spyOn(refEl, 'getBoundingClientRect').mockReturnValue({
      top: 520,
      bottom: 560,
      left: 300,
      right: 360,
      width: 60,
      height: 40,
      x: 300,
      y: 520,
      toJSON: () => ({}),
    });

    isOpen.value = true;
    await nextTick();
    await nextTick();

    expect(exposedCoords?.value.resolvedPlacement).toBe('top-start');
    // 375 - 240 - 8 = 127，确保不会溢出右边界
    expect(exposedCoords?.value.left).toBeLessThanOrEqual(127);
    expect(exposedCoords?.value.left).toBeGreaterThanOrEqual(8);

    wrapper.unmount();
  });

  it('constrains maxWidth to viewport width minus safe padding on narrow screens', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 300, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });

    let exposedStyle: ReturnType<typeof useAnchoredFloating>['floatingStyle'] | null = null;
    const Host = defineComponent({
      setup() {
        const referenceRef = ref<HTMLElement | null>(null);
        const floatingRef = ref<HTMLElement | null>(null);
        const isOpen = ref(false);
        const { floatingStyle } = useAnchoredFloating({
          referenceRef,
          floatingRef,
          isOpen,
          maxWidth: 320,
        });
        exposedStyle = floatingStyle;
        return { referenceRef, floatingRef, floatingStyle };
      },
      template: '<div ref="referenceRef"></div><div ref="floatingRef" :style="floatingStyle"></div>',
    });

    const wrapper = mount(Host);
    await nextTick();
    expect(exposedStyle?.value.maxWidth).toBe('284px');
    wrapper.unmount();
  });
});
