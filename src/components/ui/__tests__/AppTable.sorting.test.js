import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import AppTable from '../AppTable.vue';

describe('AppTable sorting & row keyboard isolation', () => {
  it('emits sort-change when clicking either th or the accessible header button', async () => {
    const wrapper = mount(AppTable, {
      props: {
        columns: [{ key: 'price', label: 'Price', sortable: true }],
        data: [{ id: 1, price: 100 }],
      },
    });

    await wrapper.get('th').trigger('click');
    expect(wrapper.emitted('sort-change')?.[0]).toEqual([{ sortBy: 'price', sortOrder: 'asc' }]);

    await wrapper.get('th button').trigger('click');
    expect(wrapper.emitted('sort-change')).toHaveLength(2);
    expect(wrapper.get('th').attributes('aria-sort')).toBe('none');
  });

  it('does not hijack Enter/Space keys fired inside interactive cell controls', async () => {
    const wrapper = mount(AppTable, {
      props: {
        columns: [{ key: 'qty', label: 'Qty' }],
        data: [{ id: 1, qty: 2 }],
        clickable: true,
      },
      slots: {
        'cell-qty': '<input data-testid="cell-input" value="2" />',
      },
    });

    const cellInput = wrapper.get('[data-testid="cell-input"]');
    const spaceEvent = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    cellInput.element.dispatchEvent(spaceEvent);
    expect(spaceEvent.defaultPrevented).toBe(false);
    expect(wrapper.emitted('row-click')).toBeUndefined();

    // 当焦点直接位于行 tr 上按 Enter 时才触发 row-click
    await wrapper.get('tbody tr').trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('row-click')).toHaveLength(1);
  });
});
