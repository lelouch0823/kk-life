import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import BrandLogo from '../BrandLogo.vue';

describe('BrandLogo', () => {
  it('renders WS-3 tile variant by default with decorative accessibility attributes', () => {
    const wrapper = mount(BrandLogo);
    const svg = wrapper.find('svg');

    expect(svg.exists()).toBe(true);
    expect(svg.classes()).toContain('brand-logo--tile');
    expect(svg.classes()).toContain('size-8');
    expect(svg.attributes('aria-hidden')).toBe('true');
    expect(svg.attributes('role')).toBeUndefined();
    expect(wrapper.find('rect.brand-logo__tile').exists()).toBe(true);
    expect(wrapper.findAll('.brand-logo__ink-tile')).toHaveLength(2);
    expect(wrapper.findAll('.brand-logo__accent-tile')).toHaveLength(2);
  });

  it('renders mark and monochrome variants without outer tile frame', () => {
    const markWrapper = mount(BrandLogo, {
      props: { variant: 'mark', size: 'lg' },
    });
    expect(markWrapper.find('svg').classes()).toContain('brand-logo--mark');
    expect(markWrapper.find('svg').classes()).toContain('size-14');
    expect(markWrapper.find('rect.brand-logo__tile').exists()).toBe(false);
    expect(markWrapper.findAll('.brand-logo__accent-mark')).toHaveLength(2);

    const monoWrapper = mount(BrandLogo, {
      props: { variant: 'monochrome', size: 'xs' },
    });
    expect(monoWrapper.find('svg').classes()).toContain('brand-logo--monochrome');
    expect(monoWrapper.find('svg').classes()).toContain('size-6');
    expect(monoWrapper.findAll('.brand-logo__fill-mono')).toHaveLength(4);
  });

  it('exposes role=img and aria-label when decorative is false', () => {
    const wrapper = mount(BrandLogo, {
      props: { decorative: false, label: 'B1OCK Index 品牌标志', size: 'xl' },
    });
    const svg = wrapper.find('svg');

    expect(svg.classes()).toContain('size-16');
    expect(svg.attributes('aria-hidden')).toBeUndefined();
    expect(svg.attributes('role')).toBe('img');
    expect(svg.attributes('aria-label')).toBe('B1OCK Index 品牌标志');
  });

  it('renders custom 1:1 B1OCK geometric SVG wordmark variant with currentColor fill and auto sizing', () => {
    const wrapper = mount(BrandLogo, {
      props: { variant: 'wordmark', size: 'auto', decorative: false, label: 'B1OCK' },
    });
    const svg = wrapper.find('svg');

    expect(svg.exists()).toBe(true);
    expect(svg.classes()).toContain('brand-logo--wordmark');
    expect(svg.classes()).toContain('w-auto');
    expect(svg.attributes('viewBox')).toBe('0 0 792 236');
    expect(svg.attributes('role')).toBe('img');
    expect(svg.attributes('aria-label')).toBe('B1OCK');
    expect(wrapper.find('g.brand-logo__wordmark').exists()).toBe(true);
    expect(wrapper.findAll('g.brand-logo__wordmark path')).toHaveLength(5);
  });
});
