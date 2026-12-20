import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import AppTable from '../AppTable.vue';

describe('AppTable SOTA behavior (virtual single-table, unified row click, scroll fade, sticky row bg)', () => {
  const columns = [
    { key: 'name', label: 'Name', width: '180px' },
    { key: 'status', label: 'Status', width: '120px' },
  ];

  const makeRows = (count) =>
    Array.from({ length: count }, (_, idx) => ({
      id: `row-${idx + 1}`,
      name: `Item ${idx + 1}`,
      status: idx % 2 === 0 ? 'active' : 'archived',
    }));

  it('renders virtual mode in a single table with spacer rows and zero nested tables', async () => {
    const wrapper = mount(AppTable, {
      props: {
        columns,
        data: makeRows(80),
        virtual: true,
        clickable: true,
        estimateSize: 56,
        ariaLabel: '商品虚拟列表',
      },
    });
    await nextTick();

    // 严格单表结构，绝不再每行嵌套 <table>
    expect(wrapper.findAll('table')).toHaveLength(1);
    expect(wrapper.get('[role="region"]').attributes('aria-label')).toBe('商品虚拟列表');

    const renderedRows = wrapper.findAll('tbody tr[data-index]');
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(80);

    // 点击虚拟行触发 row-click
    await renderedRows[0].trigger('click');
    expect(wrapper.emitted('row-click')?.[0]?.[0]).toEqual(
      expect.objectContaining({ id: 'row-1', name: 'Item 1' })
    );
  });

  it('enforces identical clickable guard and interactive-child filtering in normal and virtual modes', async () => {
    for (const virtual of [false, true]) {
      const nonClickable = mount(AppTable, {
        props: {
          columns,
          data: makeRows(3),
          virtual,
          clickable: false,
        },
      });
      await nextTick();
      const firstRow = nonClickable.find('tbody tr');
      expect(firstRow.attributes('tabindex')).toBeUndefined();
      await firstRow.trigger('click');
      expect(nonClickable.emitted('row-click')).toBeUndefined();

      const clickable = mount(AppTable, {
        props: {
          columns,
          data: makeRows(3),
          virtual,
          clickable: true,
        },
        slots: {
          'cell-status': '<button type="button" data-testid="row-action">Action</button>',
        },
      });
      await nextTick();

      // 点击行内交互子控件不得冒泡触发 row-click
      await clickable.get('[data-testid="row-action"]').trigger('click');
      expect(clickable.emitted('row-click')).toBeUndefined();

      // 点击行本身正常触发 row-click
      const rowEl = clickable.find('tbody tr');
      expect(rowEl.attributes('tabindex')).toBe('0');
      await rowEl.trigger('click');
      expect(clickable.emitted('row-click')).toHaveLength(1);

      // 键盘 Space 正常触发 row-click
      await rowEl.trigger('keydown', { key: ' ' });
      await rowEl.trigger('keyup', { key: ' ' });
      expect(clickable.emitted('row-click')).toHaveLength(2);
    }
  });

  it('propagates row highlight into sticky first column via --row-bg and toggles horizontal scroll fade indicators', async () => {
    const wrapper = mount(AppTable, {
      props: {
        columns,
        data: makeRows(2),
        stickyFirstColumn: true,
        rowClass: (row) => (row.id === 'row-1' ? 'bg-danger/5' : ''),
      },
    });
    await nextTick();

    const rows = wrapper.findAll('tbody tr');
    expect(rows[0].attributes('style')).toContain('--row-bg');
    expect(rows[0].find('td').classes()).toContain('app-table__sticky-col');

    // 模拟横向可滚动容器状态，检测左右渐隐阴影指示器
    const scrollEl = wrapper.get('[role="region"]').element;
    Object.defineProperty(scrollEl, 'scrollWidth', { value: 1200, configurable: true });
    Object.defineProperty(scrollEl, 'clientWidth', { value: 500, configurable: true });
    Object.defineProperty(scrollEl, 'scrollLeft', { value: 0, writable: true, configurable: true });

    wrapper.vm.updateHorizontalScrollIndicators();
    await nextTick();
    expect(wrapper.find('[data-table-scroll-fade="left"]').exists()).toBe(false);
    expect(wrapper.find('[data-table-scroll-fade="right"]').exists()).toBe(true);

    scrollEl.scrollLeft = 200;
    await wrapper.get('[role="region"]').trigger('scroll');
    await nextTick();
    expect(wrapper.find('[data-table-scroll-fade="left"]').exists()).toBe(true);
    expect(wrapper.find('[data-table-scroll-fade="right"]').exists()).toBe(true);

    scrollEl.scrollLeft = 700;
    await wrapper.get('[role="region"]').trigger('scroll');
    await nextTick();
    expect(wrapper.find('[data-table-scroll-fade="left"]').exists()).toBe(true);
    expect(wrapper.find('[data-table-scroll-fade="right"]').exists()).toBe(false);
  });
});
