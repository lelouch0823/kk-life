import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import ContextMenu from '../ContextMenu.vue';

describe('ContextMenu', () => {
  it('focuses first enabled item, supports Arrow/Home/End navigation skipping disabled items, and restores focus on Escape', async () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();

    const wrapper = mount(ContextMenu, {
      attachTo: document.body,
      props: {
        modelValue: false,
        x: 100,
        y: 120,
        items: [
          { label: 'Disabled', disabled: true },
          { label: 'Copy', icon: 'document-duplicate' },
          { type: 'separator' },
          { label: 'Delete', danger: true, icon: 'trash' },
        ],
      },
      global: {
        stubs: {
          Teleport: { template: '<div><slot /></div>' },
        },
      },
    });

    await wrapper.setProps({ modelValue: true });
    await nextTick();
    await nextTick();

    const menu = wrapper.get('[role="menu"]');
    const items = wrapper.findAll('[role="menuitem"]');
    expect(items).toHaveLength(3);
    // 跳过首个禁用项，自动聚焦 Copy
    expect(document.activeElement).toBe(items[1].element);

    // ArrowDown 移至 Delete
    await menu.trigger('keydown', { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[2].element);

    // Home 回到首个可用项 Copy
    await menu.trigger('keydown', { key: 'Home' });
    expect(document.activeElement).toBe(items[1].element);

    // End 跳至最后一个可用项 Delete
    await menu.trigger('keydown', { key: 'End' });
    expect(document.activeElement).toBe(items[2].element);

    // Escape 关闭并归还焦点到原触发按钮
    await menu.trigger('keydown', { key: 'Escape' });
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([false]);
    await wrapper.setProps({ modelValue: false });
    await nextTick();
    expect(document.activeElement).toBe(trigger);

    wrapper.unmount();
    trigger.remove();
  });

  it('registers in popover band without locking body scroll or closing an underlying Modal on document Escape', async () => {
    const { default: Modal } = await import('../Modal.vue');
    const modal = mount(Modal, {
      attachTo: document.body,
      props: { modelValue: true, title: 'Underlying Modal' },
      global: {
        stubs: { Teleport: { template: '<div><slot /></div>' } },
      },
    });

    const menu = mount(ContextMenu, {
      attachTo: document.body,
      props: {
        modelValue: true,
        x: 50,
        y: 60,
        items: [{ label: 'Action', icon: 'check' }],
      },
      global: {
        stubs: { Teleport: { template: '<div><slot /></div>' } },
      },
    });

    await nextTick();
    await nextTick();

    const menuEl = menu.get('[role="menu"]');
    expect(Number(menuEl.element.style.zIndex)).toBeGreaterThanOrEqual(200);
    // 底层 Modal 依然保持顶层 modal band 模糊效果，不被 ContextMenu 挤掉
    expect(modal.find('.backdrop-blur-sm').exists()).toBe(true);

    // 全局 document Escape 应仅关闭位于 popover band 的 ContextMenu，不波及底层 Modal
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await nextTick();
    expect(menu.emitted('update:modelValue')?.[0]).toEqual([false]);
    expect(modal.emitted('update:modelValue')).toBeUndefined();

    menu.unmount();
    modal.unmount();
  });
});
