import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import AppButton from '../AppButton.vue';

const mountButton = (options = {}) =>
  mount(AppButton, {
    global: { stubs: { Teleport: true } },
    ...options,
  });

describe('AppButton icon tooltip', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('auto-shows tooltip from aria-label on icon-only button and replaces native title', async () => {
    const wrapper = mountButton({
      props: { iconOnly: true, tooltipDelay: 100 },
      attrs: { 'aria-label': '删除', title: '删除' },
      slots: { 'icon-left': '<i class="test-icon" />' },
    });

    expect(wrapper.attributes('title')).toBeUndefined();
    expect(wrapper.attributes('aria-label')).toBe('删除');
    expect(wrapper.findAll('span')).toHaveLength(0);

    await wrapper.trigger('mouseenter');
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);

    vi.advanceTimersByTime(101);
    await nextTick();
    const tooltip = wrapper.get('[role="tooltip"]');
    expect(tooltip.text()).toBe('删除');
    expect(wrapper.attributes('aria-describedby')).toBe(tooltip.attributes('id'));

    await wrapper.trigger('mouseleave');
    vi.advanceTimersByTime(101);
    await nextTick();
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    expect(wrapper.attributes('aria-describedby')).toBeUndefined();
  });

  it('promotes title-only icon buttons to aria-label and suppresses native title', () => {
    const wrapper = mountButton({
      props: { iconOnly: true },
      attrs: { title: '编辑' },
      slots: { 'icon-left': '<i />' },
    });

    expect(wrapper.attributes('aria-label')).toBe('编辑');
    expect(wrapper.attributes('title')).toBeUndefined();
  });

  it('auto-detects visually icon-only buttons without icon-only prop', async () => {
    const wrapper = mountButton({
      attrs: { 'aria-label': '复制链接' },
      slots: { default: '<i class="test-icon" />' },
    });

    await wrapper.trigger('mouseenter');
    vi.advanceTimersByTime(401);
    await nextTick();
    expect(wrapper.get('[role="tooltip"]').text()).toBe('复制链接');
  });

  it('does not add custom tooltip to buttons with visible text and preserves native title', async () => {
    const wrapper = mountButton({
      attrs: { title: '保存订单', 'aria-label': '保存订单' },
      slots: { default: '保存' },
    });

    expect(wrapper.attributes('title')).toBe('保存订单');
    await wrapper.trigger('mouseenter');
    vi.advanceTimersByTime(500);
    await nextTick();
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
  });

  it('supports explicit tooltip prop and dismisses on Escape', async () => {
    const wrapper = mountButton({
      attachTo: document.body,
      props: { tooltip: '切换至销售工作台', tooltipDelay: 0, tooltipShortcut: '[' },
      slots: { default: '销售' },
    });

    await wrapper.trigger('focusin');
    await nextTick();
    const tooltip = wrapper.get('[role="tooltip"]');
    expect(tooltip.text()).toContain('切换至销售工作台');
    expect(tooltip.text()).toContain('[');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await nextTick();
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('allows opting out for external Tooltip wrappers', async () => {
    const wrapper = mountButton({
      props: { iconOnly: true, tooltipDisabled: true },
      attrs: { 'aria-label': '上传', title: '上传' },
      slots: { 'icon-left': '<i />' },
    });

    expect(wrapper.attributes('title')).toBe('上传');
    await wrapper.trigger('mouseenter');
    vi.advanceTimersByTime(500);
    await nextTick();
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
  });
});
