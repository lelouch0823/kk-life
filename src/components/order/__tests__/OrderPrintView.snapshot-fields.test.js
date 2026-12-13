import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import OrderPrintView from '@/components/order/OrderPrintView.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, paramsOrFallback) => {
      if (
        key === 'order.detail.multilineSummary' &&
        paramsOrFallback &&
        typeof paramsOrFallback === 'object'
      ) {
        return `多商品订单（${paramsOrFallback.count}项）`;
      }
      if (key === 'print.generatedBy' && paramsOrFallback && typeof paramsOrFallback === 'object') {
        return `由 ${paramsOrFallback.name} 系统生成 · ${paramsOrFallback.date}`;
      }
      if (typeof paramsOrFallback === 'string') return paramsOrFallback;
      return key;
    },
  }),
}));

vi.mock('@/composables/usePrintTemplate', () => ({
  usePrintTemplate: () => ({
    getSettingsParsed: () => ({
      companyName: 'kk-life',
      companyLogo: '',
      companyAddress: '',
      companyPhone: '',
      footerText: '',
      showQrCode: false,
      accentColor: '#111827',
    }),
  }),
}));

describe('OrderPrintView historical snapshot fallback', () => {
  it('falls back to originalData snapshot fields when currentData is sparse', () => {
    const wrapper = mount(OrderPrintView, {
      props: {
        order: {
          id: 'o-1',
          orderNo: 'SO-1',
          status: 'confirmed',
          createdAt: 1710000000000,
          quantity: 3,
          files: [],
          timeline: [],
          lines: [{ id: 'line-1', snapshotName: 'Snapshot Chair' }],
          currentData: { name: 'Current Name' },
          originalData: {
            brand: 'Archive Brand',
            series: 'Archive Series',
            size: 'Archive Size',
            color: 'Archive Color',
            material: 'Archive Material',
            remark: 'Archive Remark',
          },
        },
      },
      global: {
        stubs: {
          AppImage: true,
          OrderLineProcurementState: true,
          OrderTimeline: true,
          PrintTemplate: {
            template: '<div><slot name="header-right" /><slot name="title-meta" /><slot /></div>',
          },
        },
      },
    });

    const text = wrapper.text();
    expect(text).toContain('Current Name');
    expect(text).toContain('Archive Brand');
    expect(text).toContain('Archive Series');
    expect(text).toContain('Archive Size');
    expect(text).toContain('Archive Color');
    expect(text).toContain('Archive Material');
    expect(text).toContain('Archive Remark');
  });

  it('renders a multiline summary header and clears single-product snapshot fields for mixed orders', () => {
    const wrapper = mount(OrderPrintView, {
      props: {
        order: {
          id: 'o-2',
          orderNo: 'SO-2',
          status: 'confirmed',
          createdAt: 1710000000000,
          quantity: 5,
          files: [],
          timeline: [],
          lines: [
            { id: 'line-1', snapshotName: 'Desk', orderedQuantity: 2, displayStatus: 'ordered' },
            { id: 'line-2', snapshotName: 'Chair', orderedQuantity: 3, displayStatus: 'ordered' },
          ],
          currentData: {
            name: 'Header Snapshot',
            brand: 'KK',
            series: 'Series A',
            size: '200x90',
            color: 'Walnut',
            material: 'Wood',
            remark: 'Pack separately',
          },
          originalData: {},
        },
      },
      global: {
        stubs: {
          AppImage: true,
          OrderLineProcurementState: true,
          OrderTimeline: true,
          PrintTemplate: {
            template: '<div><slot name="header-right" /><slot name="title-meta" /><slot /></div>',
          },
        },
      },
    });

    expect(wrapper.get('[data-testid="print-field-name"]').text()).toBe('多商品订单（2项）');
    expect(wrapper.get('[data-testid="print-field-quantity"]').text()).toBe('5');
    expect(wrapper.get('[data-testid="print-field-brand"]').text()).toBe('-');
    expect(wrapper.get('[data-testid="print-field-series"]').text()).toBe('-');
    expect(wrapper.get('[data-testid="print-field-sku"]').text()).toBe('-');
    expect(wrapper.get('[data-testid="print-field-size"]').text()).toBe('-');
    expect(wrapper.get('[data-testid="print-field-color"]').text()).toBe('-');
    expect(wrapper.get('[data-testid="print-field-material"]').text()).toBe('-');
    expect(wrapper.get('[data-testid="print-field-remark"]').text()).toBe('Pack separately');
    // 行列表展示序号而非内部 UUID
    expect(wrapper.text()).not.toContain('#line-1');
    expect(wrapper.text()).not.toContain('#line-2');
  });

  it('renders SKU, deadline, customer, salesperson/store, logistics, and payment summary on print sheet', () => {
    const wrapper = mount(OrderPrintView, {
      props: {
        order: {
          id: 'o-3',
          orderNo: 'SO-3',
          status: 'confirmed',
          createdAt: 1710000000000,
          quantity: 2,
          files: [],
          timeline: [],
          customer: { name: 'Zhang San', company: 'Acme Studio', phone: '13800001111' },
          salesperson: { name: 'Alice', store: 'Flagship', phone: '13900002222' },
          storeNameSnapshot: 'Shanghai Store',
          paymentSummary: { orderAmount: 2000, totalPaid: 800, outstanding: 1200 },
          currentData: {
            name: 'Walnut Desk',
            sku: 'SKU-WD-01',
            deadline: '2026-05-01',
            carrier: 'sf',
            trackingNo: 'SF99887766',
          },
          lines: [{ id: 'uuid-secret-line-1', snapshotName: 'Walnut Desk', sku: 'SKU-WD-01', orderedQuantity: 2 }],
        },
      },
      global: {
        stubs: {
          AppImage: true,
          OrderLineProcurementState: true,
          OrderTimeline: true,
          PrintTemplate: {
            template: '<div><slot name="header-right" /><slot name="title-meta" /><slot /></div>',
          },
        },
      },
    });

    expect(wrapper.get('[data-testid="print-field-sku"]').text()).toBe('SKU-WD-01');
    expect(wrapper.get('[data-testid="print-field-deadline"]').text()).toContain('2026-05-01');
    expect(wrapper.get('[data-testid="print-customer-info"]').text()).toContain('Zhang San');
    expect(wrapper.get('[data-testid="print-customer-info"]').text()).toContain('Acme Studio');
    expect(wrapper.get('[data-testid="print-salesperson-info"]').text()).toContain('Alice');
    expect(wrapper.get('[data-testid="print-salesperson-info"]').text()).toContain('Shanghai Store');
    expect(wrapper.get('[data-testid="print-logistics-info"]').text()).toContain('SF99887766');
    expect(wrapper.get('[data-testid="print-payment-summary"]').text()).toContain('2,000');
    expect(wrapper.text()).not.toContain('uuid-secret-line-1');
  });
});
