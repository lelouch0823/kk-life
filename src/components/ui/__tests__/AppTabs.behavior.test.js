import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import AppTabs from '../AppTabs.vue';

const BASE_TABS = [
  { value: 'overview', label: '概览', controls: 'panel-overview' },
  { value: 'orders', label: '订单', count: 12, controls: 'panel-orders' },
  { value: 'locked', label: '归档', disabled: true, controls: 'panel-locked' },
  { value: 'notes', label: '备注', dot: true, controls: 'panel-notes' },
];

describe('AppTabs WAI-ARIA behavior', () => {
  it('renders role="tablist", role="tab", aria-selected, aria-controls, and roving tabindex', () => {
    const wrapper = mount(AppTabs, {
      props: {
        modelValue: 'orders',
        tabs: BASE_TABS,
        ariaLabel: '详情页签',
      },
    });

    const tablist = wrapper.get('[role="tablist"]');
    expect(tablist.attributes('aria-label')).toBe('详情页签');
    expect(tablist.attributes('aria-orientation')).toBe('horizontal');

    const tabs = wrapper.findAll('[role="tab"]');
    expect(tabs).toHaveLength(4);

    expect(tabs[0].attributes('aria-selected')).toBe('false');
    expect(tabs[0].attributes('tabindex')).toBe('-1');
    expect(tabs[0].attributes('aria-controls')).toBe('panel-overview');

    expect(tabs[1].attributes('aria-selected')).toBe('true');
    expect(tabs[1].attributes('tabindex')).toBe('0');
    expect(tabs[1].text()).toContain('12');

    expect(tabs[2].attributes('aria-disabled')).toBe('true');
    expect(tabs[2].attributes('disabled')).toBeDefined();

    // 所有 tab 均遵守 reduced-motion 规范
    expect(tabs[0].classes()).toContain('motion-reduce:transition-none');
  });

  it('supports horizontal ArrowRight/ArrowLeft/Home/End navigation while skipping disabled tabs', async () => {
    const wrapper = mount(AppTabs, {
      attachTo: document.body,
      props: {
        modelValue: 'overview',
        tabs: BASE_TABS,
        ariaLabel: '横向页签',
      },
    });

    const tabs = wrapper.findAll('[role="tab"]');

    // ArrowRight: overview -> orders
    await tabs[0].trigger('keydown', { key: 'ArrowRight' });
    await nextTick();
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['orders']);
    expect(document.activeElement).toBe(tabs[1].element);

    await wrapper.setProps({ modelValue: 'orders' });

    // ArrowRight from orders should skip disabled "locked" and land on "notes"
    await tabs[1].trigger('keydown', { key: 'ArrowRight' });
    await nextTick();
    expect(wrapper.emitted('update:modelValue')?.[1]).toEqual(['notes']);
    expect(document.activeElement).toBe(tabs[3].element);

    await wrapper.setProps({ modelValue: 'notes' });

    // ArrowRight wraps around from last tab to first enabled tab
    await tabs[3].trigger('keydown', { key: 'ArrowRight' });
    await nextTick();
    expect(wrapper.emitted('update:modelValue')?.[2]).toEqual(['overview']);
    expect(document.activeElement).toBe(tabs[0].element);

    await wrapper.setProps({ modelValue: 'overview' });

    // ArrowLeft wraps backwards to last enabled tab ("notes")
    await tabs[0].trigger('keydown', { key: 'ArrowLeft' });
    await nextTick();
    expect(wrapper.emitted('update:modelValue')?.[3]).toEqual(['notes']);
    expect(document.activeElement).toBe(tabs[3].element);

    await wrapper.setProps({ modelValue: 'notes' });

    // Home jumps to first enabled tab
    await tabs[3].trigger('keydown', { key: 'Home' });
    await nextTick();
    expect(wrapper.emitted('update:modelValue')?.[4]).toEqual(['overview']);
    expect(document.activeElement).toBe(tabs[0].element);

    await wrapper.setProps({ modelValue: 'overview' });

    // End jumps to last enabled tab
    await tabs[0].trigger('keydown', { key: 'End' });
    await nextTick();
    expect(wrapper.emitted('update:modelValue')?.[5]).toEqual(['notes']);
    expect(document.activeElement).toBe(tabs[3].element);

    wrapper.unmount();
  });

  it('supports vertical orientation with ArrowDown/ArrowUp and ignores ArrowLeft/ArrowRight', async () => {
    const wrapper = mount(AppTabs, {
      attachTo: document.body,
      props: {
        modelValue: 'overview',
        tabs: BASE_TABS,
        orientation: 'vertical',
        ariaLabel: '纵向页签',
      },
    });

    expect(wrapper.get('[role="tablist"]').attributes('aria-orientation')).toBe('vertical');
    const tabs = wrapper.findAll('[role="tab"]');

    // 横向方向键在 vertical 模式下不触发切换
    await tabs[0].trigger('keydown', { key: 'ArrowRight' });
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();

    // ArrowDown 切换至 orders
    await tabs[0].trigger('keydown', { key: 'ArrowDown' });
    await nextTick();
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['orders']);
    expect(document.activeElement).toBe(tabs[1].element);

    await wrapper.setProps({ modelValue: 'orders' });

    // ArrowUp 返回 overview
    await tabs[1].trigger('keydown', { key: 'ArrowUp' });
    await nextTick();
    expect(wrapper.emitted('update:modelValue')?.[1]).toEqual(['overview']);
    expect(document.activeElement).toBe(tabs[0].element);

    wrapper.unmount();
  });

  it('prevents selecting disabled tabs on click and supports pill variant with count badge', async () => {
    const wrapper = mount(AppTabs, {
      props: {
        modelValue: 'overview',
        tabs: BASE_TABS,
        variant: 'pill',
        stretch: true,
      },
    });

    const tabs = wrapper.findAll('[role="tab"]');
    await tabs[2].trigger('click');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();

    await tabs[1].trigger('click');
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['orders']);
    expect(wrapper.emitted('change')?.[0]).toEqual(['orders']);
  });
});
