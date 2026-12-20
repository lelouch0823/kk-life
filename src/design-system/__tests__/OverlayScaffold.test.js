import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import OverlayScaffold from '../composed/OverlayScaffold.vue';
import ActionBar from '../composed/ActionBar.vue';

const openModals = [];

vi.mock('@/composables/useModalStack', () => ({
  useModalStack: () => ({
    generateModalId: () => 'overlay-scaffold-test',
    register: vi.fn((id) => {
      if (!openModals.includes(id)) openModals.push(id);
    }),
    unregister: vi.fn((id) => {
      const index = openModals.indexOf(id);
      if (index > -1) openModals.splice(index, 1);
    }),
    shouldShowBlur: vi.fn(() => true),
    isTopModal: vi.fn(() => true),
    getZIndex: vi.fn(() => 1000),
    hasOpenModals: {
      get value() {
        return openModals.length > 0;
      },
    },
  }),
}));

describe('OverlayScaffold', () => {
  it('renders a shared overlay scaffold inside Modal with stable header/body/footer regions', () => {
    const wrapper = mount(OverlayScaffold, {
      attachTo: document.body,
      props: {
        modelValue: true,
        title: '采购建议',
        description: '先看摘要，再决定是否执行。',
        eyebrow: '采购工作台',
      },
      slots: {
        default: '<div data-testid="overlay-body-content">Body</div>',
        footer: '<button>Confirm</button>',
      },
      global: {
        stubs: {
          Teleport: {
            template: '<div><slot /></div>',
          },
        },
      },
    });

    expect(wrapper.get('[data-modal-surface="overlay-scaffold-test"]').exists()).toBe(true);
    expect(wrapper.get('[data-overlay-scaffold]').attributes('data-overlay-layout')).toBe('dialog');
    const dialog = wrapper.get('[role="dialog"]');
    const title = wrapper.get('[data-overlay-header] h2');
    expect(dialog.attributes('aria-labelledby')).toBe(title.attributes('id'));
    expect(wrapper.get('[data-overlay-header]').text()).toContain('采购建议');
    expect(wrapper.get('[data-overlay-body]').text()).toContain('Body');
    expect(wrapper.get('[data-overlay-footer]').text()).toContain('Confirm');
    wrapper.unmount();
  });

  it('supports bottom-sheet placement with mobile safe-area padding and custom #header titleId binding', () => {
    const wrapper = mount(OverlayScaffold, {
      attachTo: document.body,
      props: {
        modelValue: true,
        placement: 'bottom-sheet',
        description: '底部抽屉说明',
      },
      slots: {
        header:
          '<template #header="{ titleId }"><h2 :id="titleId" data-testid="custom-header">自定义标题</h2></template>',
        default: '<div data-testid="sheet-body">Sheet Content</div>',
      },
      global: {
        stubs: {
          Teleport: { template: '<div><slot /></div>' },
        },
      },
    });

    const dialog = wrapper.get('[role="dialog"]');
    const heading = wrapper.get('[data-testid="custom-header"]');
    expect(dialog.attributes('aria-labelledby')).toBe(heading.attributes('id'));
    expect(wrapper.get('[data-overlay-scaffold]').attributes('data-overlay-placement')).toBe(
      'bottom-sheet'
    );
    // 无 footer 的底抽屉自动为主体补充 safe-area 底部安全区内边距
    expect(wrapper.get('[data-overlay-body]').classes()).toContain(
      'pb-[max(1rem,env(safe-area-inset-bottom))]'
    );
    wrapper.unmount();
  });

  it('omits header chrome cleanly when hideHeader is true and falls back to ariaLabel without dangling aria-labelledby', () => {
    const wrapper = mount(OverlayScaffold, {
      attachTo: document.body,
      props: {
        modelValue: true,
        hideHeader: true,
        ariaLabel: '客户详情弹窗',
      },
      slots: {
        default: '<div>Detail</div>',
      },
      global: {
        stubs: {
          Teleport: { template: '<div><slot /></div>' },
        },
      },
    });

    const dialog = wrapper.get('[role="dialog"]');
    expect(wrapper.find('[data-overlay-header]').exists()).toBe(false);
    expect(dialog.attributes('aria-labelledby')).toBeUndefined();
    expect(dialog.attributes('aria-label')).toBe('客户详情弹窗');
    wrapper.unmount();
  });

  it('keeps ActionBar full-width inside flex #footer so leading metadata and actions stay aligned end-to-end', () => {
    const wrapper = mount(OverlayScaffold, {
      attachTo: document.body,
      props: {
        modelValue: true,
        title: '采购入库确认',
      },
      slots: {
        default: '<div>Form</div>',
        footer: {
          components: { ActionBar },
          template:
            '<ActionBar data-testid="po-footer-bar"><template #leading><span>共 3 项</span></template><button>保存</button></ActionBar>',
        },
      },
      global: {
        stubs: {
          Teleport: { template: '<div><slot /></div>' },
        },
      },
    });

    const footerBar = wrapper.get('[data-testid="po-footer-bar"]');
    expect(footerBar.classes()).toContain('w-full');
    expect(footerBar.classes()).toContain('justify-between');
    expect(footerBar.text()).toContain('共 3 项');
    expect(footerBar.text()).toContain('保存');
    wrapper.unmount();
  });
});
