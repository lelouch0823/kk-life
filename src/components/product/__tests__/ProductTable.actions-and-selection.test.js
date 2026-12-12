import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import ProductTable from '../ProductTable.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key) => {
      const dict = {
        'product.action.activate': '上架',
        'product.action.deactivate': '下架',
        'spaceManager.quickShare': '快捷分享',
        'common.edit': '编辑',
        'common.delete': '删除',
        'common.selectAll': '全选',
        'common.selectRow': '选择该行',
        'product.table.header.updated': '更新时间',
      };
      return dict[key] || key;
    },
  }),
}));

vi.mock('@vueuse/core', () => ({
  breakpointsTailwind: {},
  useBreakpoints: () => ({
    greater: () => ({ value: true }),
  }),
}));

const mountTable = (props = {}) =>
  mount(ProductTable, {
    props: {
      products: [
        {
          id: 'p-active',
          name: '在售商品',
          spu: 'SPU-1',
          status: 'active',
          price: 100,
          stock_quantity: 5,
          updatedAt: '2026-06-01T00:00:00.000Z',
        },
        {
          id: 'p-archived',
          name: '下架商品',
          spu: 'SPU-2',
          status: 'archived',
          price: 200,
          stock_quantity: 0,
          updatedAt: '2026-06-01T00:00:00.000Z',
        },
      ],
      selectable: true,
      selectedIds: [],
      ...props,
    },
    global: {
      stubs: {
        AppButton: {
          props: ['title'],
          template: '<button :title="title" v-bind="$attrs"><slot /></button>',
        },
        AppCheckbox: {
          props: ['checked', 'indeterminate'],
          emits: ['change'],
          template:
            '<input type="checkbox" :checked="checked" :data-indeterminate="indeterminate" v-bind="$attrs" @change="$emit(\'change\', $event.target.checked)" />',
        },
        AppIcon: {
          props: ['name'],
          template: '<i :data-icon="name" />',
        },
        AppImage: { template: '<img />' },
        AppTable: {
          props: ['columns', 'data'],
          template: `
            <div>
              <div class="header">
                <slot name="header-selection" />
              </div>
              <div v-for="row in data" :key="row.id" :data-row-id="row.id">
                <slot name="cell-selection" :row="row" />
                <slot name="cell-product" :row="row" />
                <slot name="cell-updatedAt" :row="row" :value="row.updatedAt" />
                <slot name="cell-actions" :row="row" />
              </div>
            </div>
          `,
        },
        AppTableCodeChip: { template: '<span />' },
        AppTableStatusPill: { template: '<span />' },
        StatusBadge: { template: '<span />' },
      },
    },
  });

describe('ProductTable quick status icons and multi-selection', () => {
  it('renders icon-only 上架/下架 buttons instead of 归档 text and emits status-change', async () => {
    const wrapper = mountTable();

    const activeRow = wrapper.find('[data-row-id="p-active"]');
    const deactivateBtn = activeRow.find('[data-testid="product-action-deactivate"]');
    expect(deactivateBtn.exists()).toBe(true);
    expect(deactivateBtn.attributes('title')).toBe('下架');
    expect(deactivateBtn.attributes('aria-label')).toBe('下架');
    expect(deactivateBtn.find('[data-icon="arrow-down-circle"]').exists()).toBe(true);
    expect(deactivateBtn.text().trim()).toBe('');

    const archivedRow = wrapper.find('[data-row-id="p-archived"]');
    const activateBtn = archivedRow.find('[data-testid="product-action-activate"]');
    expect(activateBtn.exists()).toBe(true);
    expect(activateBtn.attributes('title')).toBe('上架');
    expect(activateBtn.attributes('aria-label')).toBe('上架');
    expect(activateBtn.find('[data-icon="arrow-up-circle"]').exists()).toBe(true);
    expect(activateBtn.text().trim()).toBe('');

    await deactivateBtn.trigger('click');
    await activateBtn.trigger('click');

    const statusEvents = wrapper.emitted('status-change') || [];
    expect(statusEvents).toHaveLength(2);
    expect(statusEvents[0][0]).toEqual({
      product: expect.objectContaining({ id: 'p-active' }),
      status: 'archived',
    });
    expect(statusEvents[1][0]).toEqual({
      product: expect.objectContaining({ id: 'p-archived' }),
      status: 'active',
    });
  });

  it('supports single row toggle and cross-page safe select-all/deselect-all', async () => {
    const wrapper = mountTable({ selectedIds: ['p-other-page'] });

    const selectAll = wrapper.find('[data-testid="product-select-all"]');
    expect(selectAll.element.checked).toBe(false);

    // 勾选单行不丢失跨页项
    const rowCheckbox = wrapper.find('[data-testid="product-select-p-active"]');
    await rowCheckbox.setValue(true);
    expect(wrapper.emitted('update:selectedIds')[0][0]).toEqual(['p-other-page', 'p-active']);

    // 当前页全选并保留其他页已选 ID
    await selectAll.setValue(true);
    expect(wrapper.emitted('update:selectedIds')[1][0]).toEqual([
      'p-other-page',
      'p-active',
      'p-archived',
    ]);

    // 取消当前页全选只移除当前页 ID，不清空其他页 ID
    await wrapper.setProps({ selectedIds: ['p-other-page', 'p-active', 'p-archived'] });
    expect(wrapper.find('[data-testid="product-select-all"]').element.checked).toBe(true);
    await wrapper.find('[data-testid="product-select-all"]').setValue(false);
    expect(wrapper.emitted('update:selectedIds')[2][0]).toEqual(['p-other-page']);
  });

  it('uses product.table.header.updated and renders formatted updated_at instead of 未知', () => {
    const wrapper = mountTable({
      products: [
        {
          id: 'p-ts',
          name: '手工陶瓷餐盘',
          brand: 'ASTIER DE VILLATTE',
          spu: 'SPU-TS',
          status: 'active',
          price: 680,
          stock_quantity: 4,
          updated_at: 1735689600000,
        },
      ],
      searchQuery: 'tc',
    });

    const appTable = wrapper.findComponent({ name: 'AppTable' });
    const columns = appTable.exists() ? appTable.props('columns') : wrapper.vm.columns;
    const updatedCol = columns.find((col) => col.key === 'updatedAt');
    expect(updatedCol?.label).toBe('更新时间');

    const row = wrapper.find('[data-row-id="p-ts"]');
    expect(row.text()).not.toContain('未知');
    expect(row.find('mark').exists()).toBe(true);
    expect(row.find('mark').text()).toBe('陶瓷');
  });
});
