import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import AppCard from '../AppCard.vue';

describe('AppCard design contract', () => {
  it('renders glow state without runtime errors and emits click when clickable', async () => {
    const wrapper = mount(AppCard, {
      props: {
        clickable: true,
        indicator: 'purple',
        glow: true,
      },
      slots: {
        header: '<div>Header</div>',
        default: '<div>Body</div>',
      },
    });

    expect(wrapper.text()).toContain('Header');
    expect(wrapper.text()).toContain('Body');

    await wrapper.trigger('click');
    expect(wrapper.emitted('click')).toHaveLength(1);
    expect(wrapper.attributes('data-tone')).toBe('primary');
    expect(wrapper.html()).not.toContain('purple-500');
  });
});

describe('AppCard bodyClass 布局扩展（向后兼容）', () => {
  it('默认不传 bodyClass 时 body 容器仅保留 padding 类，保持原有块级行为', () => {
    const wrapper = mount(AppCard, { slots: { default: '<div data-test="content">Body</div>' } });
    const bodyDiv = wrapper.find('[data-test="content"]').element.parentElement;
    expect(bodyDiv).not.toBeNull();
    expect(bodyDiv.className.trim()).toBe('p-4');
    // 不传 bodyClass 时 body 仍是普通块级容器，不被强制 flex
    expect(bodyDiv.classList.contains('flex')).toBe(false);
  });

  it('传入 bodyClass 时与 padding 合并到 slot 直接父容器，使外部 flex 高度链不被中间 div 截断', () => {
    const wrapper = mount(AppCard, {
      props: { padding: 'p-0', bodyClass: 'flex min-h-0 flex-1 flex-col' },
      slots: {
        default: `
          <div data-test="header" class="shrink-0">Header</div>
          <div data-test="messages" class="min-h-0 flex-1 overflow-y-auto">Messages</div>
          <div data-test="input" class="shrink-0">Input</div>
        `,
      },
    });

    const messages = wrapper.find('[data-test="messages"]').element;
    const bodyEl = messages.parentElement;
    expect(bodyEl).not.toBeNull();
    // slot 三个区域处于同一个 flex-col 直接父容器中
    expect(wrapper.find('[data-test="header"]').element.parentElement).toBe(bodyEl);
    expect(wrapper.find('[data-test="input"]').element.parentElement).toBe(bodyEl);
    // 该 body 容器带齐 flex/min-h-0/flex-1/flex-col 且是卡片根节点的直接子节点
    for (const cls of ['p-0', 'flex', 'min-h-0', 'flex-1', 'flex-col']) {
      expect(bodyEl.classList.contains(cls)).toBe(true);
    }
    expect(bodyEl.parentElement).toBe(wrapper.element);
  });
});
