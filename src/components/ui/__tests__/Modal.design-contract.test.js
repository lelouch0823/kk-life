import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import Modal from '../Modal.vue';

const openModals = [];
let hasHigherPopover = false;

vi.mock('@/composables/useModalStack', () => ({
  useModalStack: () => ({
    generateModalId: () => `modal-test-${openModals.length + 1}`,
    register: vi.fn((id) => {
      if (!openModals.includes(id)) openModals.push(id);
      document.body.style.overflow = 'hidden';
    }),
    unregister: vi.fn((id) => {
      const index = openModals.indexOf(id);
      if (index > -1) {
        openModals.splice(index, 1);
        if (openModals.length === 0) {
          document.body.style.overflow = '';
        }
      }
    }),
    shouldShowBlur: vi.fn((id) => openModals.at(-1) === id),
    isTopModal: vi.fn((id) => openModals.at(-1) === id),
    isTopLayer: vi.fn((id) => !hasHigherPopover && openModals.at(-1) === id),
    getZIndex: vi.fn((id) => {
      const index = openModals.indexOf(id);
      return 1000 + Math.max(index, 0) * 10;
    }),
    hasOpenModals: {
      get value() {
        return openModals.length > 0;
      },
    },
  }),
}));

describe('Modal design contract', () => {
  beforeEach(() => {
    openModals.splice(0, openModals.length);
    hasHigherPopover = false;
    document.body.style.overflow = '';
  });

  afterEach(() => {
    openModals.splice(0, openModals.length);
    hasHigherPopover = false;
    document.body.style.overflow = '';
  });

  it('provides an accessible label for the close button', () => {
    const wrapper = mount(Modal, {
      attachTo: document.body,
      props: {
        modelValue: true,
        title: 'Example modal',
      },
      slots: {
        default: '<div>Body</div>',
      },
      global: {
        stubs: {
          Teleport: {
            template: '<div><slot /></div>',
          },
        },
      },
    });

    const closeButton = wrapper.get('button');
    expect(closeButton.attributes('aria-label')).toBeTruthy();
    expect(wrapper.get('[data-modal-surface="modal-test-1"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('keeps body scroll locked while another stacked modal remains open', async () => {
    const first = mount(Modal, {
      attachTo: document.body,
      props: {
        modelValue: true,
        title: 'First modal',
      },
      slots: {
        default: '<div>First</div>',
      },
      global: {
        stubs: {
          Teleport: {
            template: '<div><slot /></div>',
          },
        },
      },
    });

    const second = mount(Modal, {
      attachTo: document.body,
      props: {
        modelValue: true,
        title: 'Second modal',
      },
      slots: {
        default: '<div>Second</div>',
      },
      global: {
        stubs: {
          Teleport: {
            template: '<div><slot /></div>',
          },
        },
      },
    });

    expect(document.body.style.overflow).toBe('hidden');

    await second.setProps({ modelValue: false });
    await nextTick();

    expect(document.body.style.overflow).toBe('hidden');

    first.unmount();
    second.unmount();
    expect(document.body.style.overflow).toBe('');
  });

  it('ignores Escape already consumed by an inner overlay (defaultPrevented)', async () => {
    const wrapper = mount(Modal, {
      attachTo: document.body,
      props: { modelValue: true, title: 'Form modal' },
      slots: { default: '<div>Body</div>' },
      global: {
        stubs: { Teleport: { template: '<div><slot /></div>' } },
      },
    });
    const emitted = () => wrapper.emitted('update:modelValue');

    // 内层浮层（如 Select 下拉）已 preventDefault 的 Esc 不应关闭 Modal
    const consumed = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    consumed.preventDefault();
    document.dispatchEvent(consumed);
    await nextTick();
    expect(emitted()).toBeUndefined();

    // 未消费的 Esc 正常关闭
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await nextTick();
    expect(emitted()).toBeTruthy();
    expect(emitted()[0]).toEqual([false]);

    wrapper.unmount();
  });

  it('supports bottom-sheet placement, themeClass passthrough, and >=44px close button', () => {
    const wrapper = mount(Modal, {
      attachTo: document.body,
      props: {
        modelValue: true,
        title: 'Filter Sheet',
        placement: 'bottom-sheet',
        themeClass: 'sales-editorial-theme',
      },
      slots: {
        default: '<div>Filters</div>',
      },
      global: {
        stubs: { Teleport: { template: '<div><slot /></div>' } },
      },
    });

    const backdrop = wrapper.get('.fixed');
    expect(backdrop.classes()).toContain('sales-editorial-theme');
    expect(backdrop.classes()).toContain('items-end');

    const surface = wrapper.get('[data-modal-placement="bottom-sheet"]');
    expect(surface.exists()).toBe(true);

    const closeButton = wrapper.get('button');
    expect(closeButton.classes()).toContain('min-h-11');
    expect(closeButton.classes()).toContain('min-w-11');

    wrapper.unmount();
  });

  it('prevents closing when pointerdown starts inside dialog and releases on backdrop', async () => {
    const wrapper = mount(Modal, {
      attachTo: document.body,
      props: { modelValue: true, title: 'Drag Select Guard' },
      slots: { default: '<input data-testid="field" />' },
      global: {
        stubs: { Teleport: { template: '<div><slot /></div>' } },
      },
    });

    const backdrop = wrapper.get('[data-modal-backdrop]');
    const input = wrapper.get('[data-testid="field"]');

    // 模拟在输入框按下并拖动到遮罩上松手
    await input.trigger('pointerdown');
    await backdrop.trigger('click');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();

    // 正常点击遮罩仍可关闭
    await backdrop.trigger('pointerdown');
    await backdrop.trigger('click');
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([false]);

    wrapper.unmount();
  });

  it('supports bodyFlex, describedBy, ariaLabel, and container autoFocus', async () => {
    const wrapper = mount(Modal, {
      attachTo: document.body,
      props: {
        modelValue: true,
        ariaLabel: 'Custom Dialog',
        describedBy: 'desc-id',
        bodyFlex: true,
        autoFocus: 'container',
      },
      slots: { default: '<p id="desc-id">Details</p>' },
      global: {
        stubs: { Teleport: { template: '<div><slot /></div>' } },
      },
    });

    await nextTick();
    const dialog = wrapper.get('[role="dialog"]');
    expect(dialog.attributes('aria-label')).toBe('Custom Dialog');
    expect(dialog.attributes('aria-describedby')).toBe('desc-id');
    expect(wrapper.get('[data-modal-body]').classes()).toContain('flex-col');
    expect(document.activeElement).toBe(dialog.element);

    wrapper.unmount();
  });

  it('does not overwrite existing body scroll lock when mounted closed and ignores Escape while a higher popover layer is open', async () => {
    // 模拟抽屉层已锁定滚动条
    document.body.style.overflow = 'hidden';
    const closedModal = mount(Modal, {
      attachTo: document.body,
      props: { modelValue: false, title: 'Closed Modal' },
      global: { stubs: { Teleport: { template: '<div><slot /></div>' } } },
    });
    expect(document.body.style.overflow).toBe('hidden');
    closedModal.unmount();

    const activeModal = mount(Modal, {
      attachTo: document.body,
      props: { modelValue: true, title: 'Layered Modal' },
      global: { stubs: { Teleport: { template: '<div><slot /></div>' } } },
    });

    hasHigherPopover = true;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await nextTick();
    expect(activeModal.emitted('update:modelValue')).toBeUndefined();

    hasHigherPopover = false;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    await nextTick();
    expect(activeModal.emitted('update:modelValue')?.[0]).toEqual([false]);

    activeModal.unmount();
  });

  it('prevents dangling aria-labelledby when #header overrides default title and binds titleId when scoped slot uses it', async () => {
    const unbound = mount(Modal, {
      attachTo: document.body,
      props: { modelValue: true, title: 'Custom Header Fallback' },
      slots: {
        header: '<div>Custom Header Without Id</div>',
        default: '<div>Body</div>',
      },
      global: { stubs: { Teleport: { template: '<div><slot /></div>' } } },
    });
    await nextTick();

    const unboundDialog = unbound.get('[role="dialog"]');
    expect(unboundDialog.attributes('aria-labelledby')).toBeUndefined();
    expect(unboundDialog.attributes('aria-label')).toBe('Custom Header Fallback');
    unbound.unmount();

    const bound = mount(Modal, {
      attachTo: document.body,
      props: { modelValue: true, title: 'Scoped Header' },
      slots: {
        header: `<template #header="{ titleId }"><h3 :id="titleId">Scoped Heading</h3></template>`,
        default: '<div>Body</div>',
      },
      global: { stubs: { Teleport: { template: '<div><slot /></div>' } } },
    });
    await nextTick();
    await nextTick();

    const boundDialog = bound.get('[role="dialog"]');
    const labelledBy = boundDialog.attributes('aria-labelledby');
    expect(labelledBy).toBeTruthy();
    expect(bound.find(`[id="${labelledBy}"]`).exists()).toBe(true);
    bound.unmount();
  });

  it('adds bottom safe-area padding to bottom-sheet body when footer slot is omitted and wraps focus with Tab', async () => {
    const triggerBtn = document.createElement('button');
    document.body.appendChild(triggerBtn);
    triggerBtn.focus();

    const wrapper = mount(Modal, {
      attachTo: document.body,
      props: {
        modelValue: true,
        title: 'Sheet Without Footer',
        placement: 'bottom-sheet',
      },
      slots: {
        default: '<button data-testid="first-btn">First</button><button data-testid="last-btn">Last</button>',
      },
      global: { stubs: { Teleport: { template: '<div><slot /></div>' } } },
    });
    await nextTick();

    const body = wrapper.get('[data-modal-body]');
    expect(body.classes()).toContain('p-4');
    expect(body.classes()).toContain('sm:p-6');
    expect(body.classes()).toContain('pb-[max(1rem,env(safe-area-inset-bottom))]');

    const firstBtn = wrapper.get('[data-testid="first-btn"]').element;
    const lastBtn = wrapper.get('[data-testid="last-btn"]').element;
    lastBtn.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', cancelable: true }));
    expect(document.activeElement).not.toBe(triggerBtn);
    expect(wrapper.get('[role="dialog"]').element.contains(document.activeElement)).toBe(true);

    // 关闭弹窗后焦点归还至触发按钮
    await wrapper.setProps({ modelValue: false });
    await nextTick();
    expect(document.activeElement).toBe(triggerBtn);

    void firstBtn;
    wrapper.unmount();
    triggerBtn.remove();
  });
});
