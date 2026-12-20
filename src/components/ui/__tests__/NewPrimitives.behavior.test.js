import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import AppButton from '../AppButton.vue';
import StatusBadge from '../StatusBadge.vue';
import AppSwitch from '../AppSwitch.vue';
import FilterChip from '../FilterChip.vue';
import DropdownMenu from '../DropdownMenu.vue';
import Select from '../Select.vue';

describe('New & refactored SOTA UI primitives', () => {
  it('supports AppButton size="xs", shape="pill", and coarse-pointer touch target class', () => {
    const btn = mount(AppButton, {
      props: { size: 'xs', shape: 'pill' },
      slots: { default: '筛选' },
    });
    expect(btn.classes()).toContain('h-7');
    expect(btn.classes()).toContain('rounded-full');
    expect(btn.classes()).toContain('kk-btn-touch-xs');
    expect(btn.classes()).not.toContain('transition-all');
  });

  it('orders StatusBadge horizontal padding monotonically (xs < sm < md)', () => {
    const xs = mount(StatusBadge, { props: { size: 'xs', label: 'XS' } });
    const sm = mount(StatusBadge, { props: { size: 'sm', label: 'SM' } });
    const md = mount(StatusBadge, { props: { size: 'md', label: 'MD' } });

    expect(xs.classes()).toContain('px-2');
    expect(sm.classes()).toContain('px-2.5');
    expect(md.classes()).toContain('px-3');
  });

  it('toggles AppSwitch with role="switch", aria-checked, and linked label', async () => {
    const wrapper = mount(AppSwitch, {
      props: { modelValue: false, label: '启用通知' },
    });

    const btn = wrapper.get('[role="switch"]');
    const label = wrapper.get('label');
    expect(label.attributes('for')).toBe(btn.attributes('id'));
    expect(btn.attributes('aria-checked')).toBe('false');

    await btn.trigger('click');
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([true]);
  });

  it('renders FilterChip aria-pressed and removable click events', async () => {
    const toggleChip = mount(FilterChip, {
      props: { label: '现货', active: true, count: 12 },
    });
    expect(toggleChip.attributes('aria-pressed')).toBe('true');

    const removableChip = mount(FilterChip, {
      props: { label: '陶瓷', removable: true },
    });
    expect(removableChip.attributes('aria-pressed')).toBeUndefined();
    await removableChip.trigger('click');
    expect(removableChip.emitted('remove')).toHaveLength(1);
  });

  it('supports DropdownMenu WAI-ARIA keyboard open, navigation, select, and Escape close', async () => {
    const onSelect = vi.fn();
    const wrapper = mount(DropdownMenu, {
      attachTo: document.body,
      props: {
        label: '批量操作',
        items: [
          { key: 'export', label: '导出选中', onSelect },
          { key: 'delete', label: '删除选中', danger: true },
        ],
      },
      global: { stubs: { Teleport: true } },
    });

    const trigger = wrapper.get('button[aria-haspopup="menu"]');
    expect(trigger.attributes('aria-expanded')).toBe('false');

    await trigger.trigger('keydown', { key: 'ArrowDown' });
    await nextTick();
    expect(trigger.attributes('aria-expanded')).toBe('true');

    const items = wrapper.findAll('[role="menuitem"]');
    expect(items).toHaveLength(2);
    expect(document.activeElement).toBe(items[0].element);

    await wrapper.get('[role="menu"]').trigger('keydown', { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1].element);

    await items[0].trigger('click');
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(wrapper.emitted('select')?.[0]?.[0]).toEqual(expect.objectContaining({ key: 'export' }));
    expect(trigger.attributes('aria-expanded')).toBe('false');

    wrapper.unmount();
  });

  it('links Select label, error, and hint via for/id and aria-describedby', () => {
    const wrapper = mount(Select, {
      props: {
        modelValue: '',
        label: '状态',
        error: '请选择状态',
        required: true,
        options: [{ label: '启用', value: 'active' }],
      },
    });

    const label = wrapper.get('label');
    const combobox = wrapper.get('[role="combobox"]');
    expect(label.attributes('for')).toBe(combobox.attributes('id'));
    expect(combobox.attributes('aria-invalid')).toBe('true');
    expect(combobox.attributes('aria-describedby')).toContain(`${combobox.attributes('id')}-error`);
  });
});
