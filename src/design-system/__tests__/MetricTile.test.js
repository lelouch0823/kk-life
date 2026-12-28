import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import MetricTile from '../composed/MetricTile.vue';

describe('MetricTile', () => {
  it('supports a flat mode without card shadows', () => {
    const wrapper = mount(MetricTile, {
      props: {
        label: 'Confirmed',
        value: 12,
        flat: true,
      },
    });

    expect(wrapper.classes()).toContain('shadow-none');
    expect(wrapper.classes()).not.toContain('shadow-sm');
  });

  it('stacks meta content vertically on small screens and aligns rows on desktop', () => {
    const wrapper = mount(MetricTile, {
      props: { label: 'Pending', value: 2, meta: 'Waiting' },
      slots: { 'meta-trailing': '<span data-testid="badge">0</span>' },
    });

    const metaRow = wrapper.get('[data-testid="badge"]').element.parentElement.parentElement;
    expect(metaRow.className).toContain('flex-col');
    expect(metaRow.className).toContain('sm:flex-row');
  });

  it('supports a compact density for narrow side panels', () => {
    const wrapper = mount(MetricTile, {
      props: { label: 'First Order', value: '2026/12/27', compact: true },
    });

    expect(wrapper.classes()).toContain('p-3');
    expect(wrapper.classes()).not.toContain('sm:p-5');
    const valueEl = wrapper.get('.font-mono');
    expect(valueEl.classes()).toContain('text-base');
    expect(valueEl.classes()).not.toContain('text-xl');
  });

  it('normalizes legacy tone aliases to canonical shared tones', () => {
    const wrapper = mount(MetricTile, {
      props: {
        label: 'Shipping',
        value: 4,
        tone: 'cyan',
      },
    });

    expect(wrapper.attributes('data-tone')).toBe('info');
    expect(wrapper.html()).not.toContain('cyan-500');
  });
});
