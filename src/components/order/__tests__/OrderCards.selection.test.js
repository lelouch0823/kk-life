import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import OrderCards from '../OrderCards.vue';

const SAMPLE_ORDERS = [
  {
    id: 'ord-1',
    orderNo: 'ORD-2026-001',
    productName: '青瓷花瓶',
    salespersonName: '林顾问',
    store: '旗舰店',
    createdAt: '2026-12-20T08:00:00Z',
  },
  {
    id: 'ord-2',
    orderNo: 'ORD-2026-002',
    productName: '胡桃木托盘',
    salespersonName: '陈顾问',
    store: '西湖店',
    createdAt: '2026-12-20T09:00:00Z',
  },
];

const mountCards = (props = {}) =>
  mount(OrderCards, {
    props: {
      data: SAMPLE_ORDERS,
      loading: false,
      selectable: true,
      selectedIds: [],
      canManage: true,
      ...props,
    },
    global: {
      stubs: {
        AppImage: true,
        Skeleton: true,
        EmptyState: true,
      },
    },
  });

describe('OrderCards mobile multi-select parity', () => {
  it('hides selection bar and card checkboxes when selectable is false', () => {
    const wrapper = mountCards({ selectable: false });
    expect(wrapper.find('[data-testid="order-cards-selection-bar"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="order-card-select-ord-1"]').exists()).toBe(false);
  });

  it('toggles single order selection without triggering card detail navigation', async () => {
    const wrapper = mountCards({ selectedIds: [] });

    const firstCheckbox = wrapper.get('[data-testid="order-card-select-ord-1"]');
    await firstCheckbox.setValue(true);

    expect(wrapper.emitted('update:selectedIds')?.[0]).toEqual([['ord-1']]);
    expect(wrapper.emitted('detail')).toBeUndefined();
  });

  it('supports select-all, preserves cross-page selectedIds, and clears selection', async () => {
    const wrapper = mountCards({ selectedIds: ['off-page-99', 'ord-1'] });

    // 仅部分当前页被选中时，全选框应处于 indeterminate 状态
    const selectAllCheckbox = wrapper.get('[data-testid="order-cards-select-all"]');
    expect(selectAllCheckbox.element.indeterminate).toBe(true);
    expect(wrapper.get('[data-testid="order-cards-selected-count"]').text()).toContain('2');

    // 点击全选：合并当前页所有 ID 并保留跨页 ID
    await selectAllCheckbox.setValue(true);
    expect(wrapper.emitted('update:selectedIds')?.[0]).toEqual([
      ['off-page-99', 'ord-1', 'ord-2'],
    ]);

    // 当当前页全部选中后再次取消全选：仅移除当前页，保留跨页选中项
    await wrapper.setProps({ selectedIds: ['off-page-99', 'ord-1', 'ord-2'] });
    await selectAllCheckbox.setValue(false);
    expect(wrapper.emitted('update:selectedIds')?.[1]).toEqual([['off-page-99']]);

    // 点击清空选择按钮：重置为空数组
    await wrapper.get('[data-testid="order-cards-clear-selection"]').trigger('click');
    expect(wrapper.emitted('update:selectedIds')?.[2]).toEqual([[]]);
  });
});

describe('OrderManager single-slot filters and mobile batch parity contract', () => {
  it('mounts OrderFilters once in ManagementListShell #filters and binds selectedIds to OrderCards', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/components/OrderManager.vue'),
      'utf8'
    );

    const filterMatches = source.match(/<OrderFilters\b/g) || [];
    expect(filterMatches).toHaveLength(1);
    expect(source).toMatch(/#filters[\s\S]*<OrderFilters\b/);
    expect(source).toMatch(
      /<OrderCards[\s\S]*v-model:selected-ids="selectedIds"[\s\S]*:selectable="canManageOrders"/
    );
    expect(source).toContain('<OrderBatchActions');
  });
});
