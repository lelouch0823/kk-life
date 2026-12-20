import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import OrderWorkflowModal from '@/components/order/OrderWorkflowModal.vue';
import ProductDetailModal from '@/components/product/ProductDetailModal.vue';
import ProductWorkflowModal from '@/components/product/ProductWorkflowModal.vue';
import CustomerDetailPanel from '@/components/customer/CustomerDetailPanel.vue';

vi.mock('@/composables/useModalStack', () => ({
  useModalStack: () => ({
    generateModalId: () => 'overlay-migration-test',
    register: vi.fn(),
    unregister: vi.fn(),
    shouldShowBlur: vi.fn(() => true),
    isTopModal: vi.fn(() => true),
    getZIndex: vi.fn(() => 1000),
    hasOpenModals: { value: true },
  }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    authFetchJson: vi.fn().mockResolvedValue({ success: true, data: {} }),
  }),
}));

const MIGRATED_MODALS = [
  'src/components/OrderEditModal.vue',
  'src/components/order/OrderWorkflowModal.vue',
  'src/components/product/ProductCreateModal.vue',
  'src/components/product/ProductDetailModal.vue',
  'src/components/product/ProductWorkflowModal.vue',
  'src/components/SpaceDetailModal.vue',
  'src/components/ShareManagementModal.vue',
  'src/views/FileManager/TrashModal.vue',
  'src/components/customer/CustomerDetailPanel.vue',
];

describe('OverlayScaffold modal convergence (9 core complex modals)', () => {
  it('routes all 9 complex modals through OverlayScaffold with bottom-sheet mobile support', () => {
    for (const relPath of MIGRATED_MODALS) {
      const source = readFileSync(resolve(process.cwd(), relPath), 'utf8');
      expect(source, `${relPath} should import OverlayScaffold`).toContain(
        "import OverlayScaffold from '@/design-system/composed/OverlayScaffold.vue'"
      );
      expect(source, `${relPath} should render <OverlayScaffold`).toContain('<OverlayScaffold');
      expect(source, `${relPath} should declare placement="bottom-sheet"`).toContain(
        'placement="bottom-sheet"'
      );
      if (relPath !== 'src/components/product/ProductCreateModal.vue') {
        expect(source, `${relPath} should not use direct <Modal>`).not.toMatch(/<Modal\b/);
      }
    }
  });

  it('mounts OrderWorkflowModal inside OverlayScaffold with linked heading and bottom-sheet layout', () => {
    const wrapper = mount(OrderWorkflowModal, {
      attachTo: document.body,
      props: {
        modelValue: true,
        order: { id: 'o1', orderNo: 'ORD-001', status: 'pending', items: [] },
      },
      global: {
        stubs: {
          Teleport: { template: '<div><slot /></div>' },
          OrderDetail: { template: '<div data-testid="stub-order-detail">Detail</div>' },
        },
      },
    });

    const scaffold = wrapper.get('[data-overlay-scaffold]');
    expect(scaffold.attributes('data-overlay-placement')).toBe('bottom-sheet');
    const dialog = wrapper.get('[role="dialog"]');
    const headingId = dialog.attributes('aria-labelledby');
    const descId = dialog.attributes('aria-describedby');
    expect(headingId).toBeTruthy();
    expect(wrapper.find(`#${headingId}`).exists()).toBe(true);
    expect(descId).toBeTruthy();
    expect(wrapper.find(`#${descId}`).text()).toContain('ORD-001');
    wrapper.unmount();
  });

  it('mounts ProductDetailModal inside OverlayScaffold with header-actions and valid accessible naming', () => {
    const wrapper = mount(ProductDetailModal, {
      attachTo: document.body,
      props: {
        show: true,
        product: { id: 'p1', name: '青花瓷茶杯', sku: 'CUP-01' },
      },
      slots: {
        'header-actions': '<button data-testid="detail-header-action">编辑</button>',
      },
      global: {
        stubs: {
          Teleport: { template: '<div><slot /></div>' },
          ProductDetail: { template: '<div data-testid="stub-product-detail">Detail</div>' },
        },
      },
    });

    expect(wrapper.get('[data-overlay-scaffold]').attributes('data-overlay-placement')).toBe(
      'bottom-sheet'
    );
    const dialog = wrapper.get('[role="dialog"]');
    const headingId = dialog.attributes('aria-labelledby');
    expect(headingId).toBeTruthy();
    expect(wrapper.find(`#${headingId}`).exists()).toBe(true);
    expect(wrapper.find('[data-testid="detail-header-action"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('mounts ProductWorkflowModal inside OverlayScaffold with valid accessible dialog naming', () => {
    const wrapper = mount(ProductWorkflowModal, {
      attachTo: document.body,
      props: {
        modelValue: true,
        product: { id: 'p1', name: '青花瓷茶杯', sku: 'CUP-01' },
      },
      global: {
        stubs: {
          Teleport: { template: '<div><slot /></div>' },
          ProductDetail: { template: '<div data-testid="stub-product-detail">Detail</div>' },
        },
      },
    });

    expect(wrapper.get('[data-overlay-scaffold]').attributes('data-overlay-placement')).toBe(
      'bottom-sheet'
    );
    const dialog = wrapper.get('[role="dialog"]');
    const headingId = dialog.attributes('aria-labelledby');
    expect(headingId).toBeTruthy();
    expect(wrapper.find(`#${headingId}`).text().trim().length).toBeGreaterThan(0);
    wrapper.unmount();
  });

  it('mounts CustomerDetailPanel desktop mode through OverlayScaffold with valid dialog aria naming', () => {
    const wrapper = mount(CustomerDetailPanel, {
      attachTo: document.body,
      props: {
        modelValue: true,
        customer: { id: 'c1', name: '张三' },
      },
      global: {
        stubs: {
          Teleport: { template: '<div><slot /></div>' },
          CustomerDetailContent: { template: '<div data-testid="stub-customer-content" />' },
        },
      },
    });

    expect(wrapper.get('[data-overlay-scaffold]').attributes('data-overlay-placement')).toBe(
      'bottom-sheet'
    );
    const dialog = wrapper.get('[role="dialog"]');
    const headingId = dialog.attributes('aria-labelledby');
    expect(headingId).toBeTruthy();
    expect(wrapper.find(`#${headingId}`).text()).toContain('张三');
    wrapper.unmount();
  });
});
