import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import Tooltip from '../Tooltip.vue';

describe('Tooltip Component', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should render trigger content', () => {
    const wrapper = mount(Tooltip, {
      props: { content: 'Tooltip text' },
      slots: { default: '<button id="trigger">Hover me</button>' },
    });

    expect(wrapper.find('#trigger').exists()).toBe(true);
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
  });

  it('should show tooltip after delay on mouseenter and link aria-describedby', async () => {
    const wrapper = mount(Tooltip, {
      props: { content: 'Tooltip text', delay: 100 },
      slots: { default: '<button id="trigger">Trigger</button>' },
      global: {
        stubs: {
          Teleport: true,
        },
      },
    });

    await wrapper.trigger('mouseenter');

    expect(wrapper.vm.isVisible).toBe(false);

    vi.advanceTimersByTime(101);
    await nextTick();
    expect(wrapper.vm.isVisible).toBe(true);

    const tooltip = wrapper.get('[role="tooltip"]');
    expect(wrapper.get('#trigger').attributes('aria-describedby')).toBe(tooltip.attributes('id'));
  });

  it('should hide tooltip after hideDelay on mouseleave and stay open when hovered (WCAG 1.4.13)', async () => {
    const wrapper = mount(Tooltip, {
      props: { content: 'Tooltip text', hideDelay: 120 },
      slots: { default: '<button>Trigger</button>' },
      global: {
        stubs: {
          Teleport: true,
        },
      },
    });

    wrapper.vm.isVisible = true;
    await nextTick();

    await wrapper.trigger('mouseleave');
    // WCAG 1.4.13 Hoverable：离开触发器时允许指针移入气泡
    expect(wrapper.vm.isVisible).toBe(true);

    await wrapper.get('[role="tooltip"]').trigger('mouseenter');
    vi.advanceTimersByTime(200);
    expect(wrapper.vm.isVisible).toBe(true);

    await wrapper.get('[role="tooltip"]').trigger('mouseleave');
    vi.advanceTimersByTime(130);
    expect(wrapper.vm.isVisible).toBe(false);
  });

  it('should dismiss tooltip immediately on Escape (WCAG 1.4.13)', async () => {
    const wrapper = mount(Tooltip, {
      attachTo: document.body,
      props: { content: 'Dismissable tip', delay: 0 },
      slots: { default: '<button>Trigger</button>' },
      global: {
        stubs: {
          Teleport: true,
        },
      },
    });

    await wrapper.trigger('focusin');
    await nextTick();
    expect(wrapper.vm.isVisible).toBe(true);

    const esc = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    document.dispatchEvent(esc);
    await nextTick();
    expect(wrapper.vm.isVisible).toBe(false);

    wrapper.unmount();
  });
});
