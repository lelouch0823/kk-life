import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import SalesProductCard from '../SalesProductCard.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    locale: { value: 'zh-CN' },
    t: (key, fallbackOrParams) => {
      if (typeof fallbackOrParams === 'string') return fallbackOrParams;
      if (fallbackOrParams && typeof fallbackOrParams === 'object') {
        return `${key}:${JSON.stringify(fallbackOrParams)}`;
      }
      return key;
    },
  }),
}));

describe('SalesProductCard', () => {
  const baseProduct = {
    id: 'prod-rivet-1',
    name: '铆钉水壶',
    brand: 'ASTIER DE VILLATTE',
    series: 'RIVET',
    category: '餐具/周边',
    spu: 'VSERVT1',
    sku: 'VSERVT1',
    price: 1500,
    currency: 'CNY',
    availableQuantity: 0,
    replenishmentQuantity: 0,
    upstreamCodeCount: 2,
    primaryUpstreamCode: {
      id: 'vuc-1',
      system_code: 'OQ6NU3470',
      supplier_code: 'VSERVT1-DL',
      year: '2026',
      standard_price: 1500,
    },
  };

  it('displays only the primary system code as SKU alongside retail price in grid layout', () => {
    const wrapper = mount(SalesProductCard, {
      props: {
        product: baseProduct,
        layout: 'grid',
      },
      global: {
        stubs: { AppIcon: true, SalesColorSwatch: true },
      },
    });

    const skuEl = wrapper.get('[data-testid="sales-card-sku"]');
    expect(skuEl.text()).toBe('OQ6NU3470');
    expect(skuEl.text()).not.toContain('VSERVT1-DL');
    expect(wrapper.get('[data-testid="sales-card-more-codes"]').text()).toBe('+1');
    const priceEl = wrapper.get('[data-testid="sales-card-price"]');
    expect(priceEl.text()).toContain('1,500');
    expect(priceEl.classes()).toContain('whitespace-nowrap');
    expect(priceEl.classes()).not.toContain('truncate');
    expect(wrapper.get('[data-testid="sales-card-stock-status"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="sales-card-eyebrow"]').text()).toContain('ASTIER DE VILLATTE');
  });

  it('displays single primary system code and retail price cleanly in row layout and omits zero prices', () => {
    const wrapper = mount(SalesProductCard, {
      props: {
        product: { ...baseProduct, price: 1280.5 },
        layout: 'row',
      },
      global: {
        stubs: { AppIcon: true, SalesColorSwatch: true },
      },
    });

    expect(wrapper.get('[data-testid="sales-card-sku"]').text()).toBe('OQ6NU3470');
    expect(wrapper.get('[data-testid="sales-card-price"]').text()).toContain('1,280');
    expect(wrapper.get('[data-testid="sales-card-price"]').text()).toContain('.50');

    const unpricedWrapper = mount(SalesProductCard, {
      props: {
        product: { ...baseProduct, price: 0, primaryUpstreamCode: { system_code: 'OQ6NU3470' } },
        layout: 'grid',
      },
      global: {
        stubs: { AppIcon: true, SalesColorSwatch: true },
      },
    });
    expect(unpricedWrapper.find('[data-testid="sales-card-price"]').exists()).toBe(false);
  });

  it('shows +N badge for >4 colors, distinguishes single vs multi-variant CTA with bag badge, and falls back gracefully on image error', async () => {
    const multiWrapper = mount(SalesProductCard, {
      props: {
        product: {
          ...baseProduct,
          primaryImage: '/file/broken-img',
          colorSwatches: ['象牙白', '曜石黑', '焦糖棕', '燕麦色', '香槟金', '墨绿'],
        },
        layout: 'grid',
      },
      global: {
        stubs: { AppIcon: true, SalesColorSwatch: true },
      },
    });

    expect(multiWrapper.get('[data-testid="sales-card-more-colors"]').text()).toBe('+2');
    expect(multiWrapper.get('[data-testid="sales-card-quick-action"]').text()).toBe('选规格');

    // 破图时降级为占位图，不再保留 <img>
    await multiWrapper.get('img').trigger('error');
    expect(multiWrapper.find('img').exists()).toBe(false);

    const singleWrapper = mount(SalesProductCard, {
      props: {
        product: {
          ...baseProduct,
          availableQuantity: 5,
          replenishmentQuantity: 8,
          singleVariant: { id: 'var-single', sku: 'VSERVT1-S', availableQuantity: 5 },
        },
        layout: 'row',
        bagQty: 3,
        quickOrderLabel: '+ 加预订',
      },
      global: {
        stubs: { AppIcon: true, SalesColorSwatch: true },
      },
    });

    expect(singleWrapper.get('[data-testid="sales-card-quick-action"]').text()).toBe('+ 加预订');
    expect(singleWrapper.get('[data-testid="sales-card-bag-badge"]').text()).toBe('3');
    // 横卡独立展示库存与在途补货数量
    expect(singleWrapper.text()).toContain('现货 5 件');
    expect(singleWrapper.text()).toContain('在途 +8');
  });

  it('renders 1:1 aspect-square + object-contain uncropped frames and @container query hooks in both grid and row modes', () => {
    const gridWrapper = mount(SalesProductCard, {
      props: {
        product: { ...baseProduct, primaryImage: '/file/plate-1' },
        layout: 'grid',
      },
      global: {
        stubs: { AppIcon: true, SalesColorSwatch: true },
      },
    });
    expect(gridWrapper.get('article').classes()).toContain('sales-product-card-cq');
    const gridImg = gridWrapper.get('img');
    expect(gridImg.classes()).toContain('object-contain');
    expect(gridImg.element.parentElement.className).toContain('aspect-square');
    expect(gridImg.element.parentElement.className).not.toContain('p-1.5');

    const rowWrapper = mount(SalesProductCard, {
      props: {
        product: { ...baseProduct, primaryImage: '/file/plate-1' },
        layout: 'row',
      },
      global: {
        stubs: { AppIcon: true, SalesColorSwatch: true },
      },
    });
    expect(rowWrapper.get('article').classes()).toContain('sales-product-card-cq');
    const rowImg = rowWrapper.get('img');
    expect(rowImg.classes()).toContain('object-contain');
    expect(rowImg.element.parentElement.className).toContain('aspect-square');
    expect(rowImg.element.parentElement.className).not.toContain('p-1.5');
  });

  it('does not flash green check state on quick-add when bagQty does not increase (e.g. bag_full)', async () => {
    const wrapper = mount(SalesProductCard, {
      props: {
        product: {
          ...baseProduct,
          availableQuantity: 5,
          singleVariant: { id: 'var-single', sku: 'VSERVT1-S', availableQuantity: 5 },
        },
        layout: 'grid',
        bagQty: 0,
      },
      global: {
        stubs: {
          AppIcon: { props: ['name'], template: '<i :data-icon-name="name" />' },
          SalesColorSwatch: true,
        },
      },
    });

    const btn = wrapper.get('[data-testid="sales-card-quick-action"]');
    await btn.trigger('click');
    // bagQty 未增长且父组件未调用 confirmAdded 时，不得误闪勾号成功态
    expect(wrapper.find('[data-icon-name="check"]').exists()).toBe(false);

    // 父组件实际入袋使 bagQty 增长后才展示绿色成功态
    await wrapper.setProps({ bagQty: 1 });
    expect(wrapper.find('[data-icon-name="check"]').exists()).toBe(true);
  });
});
