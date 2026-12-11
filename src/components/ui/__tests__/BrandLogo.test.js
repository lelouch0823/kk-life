import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import BrandLogo from '../BrandLogo.vue';

describe('BrandLogo', () => {
  it('renders tile variant by default with decorative accessibility attributes', () => {
    const wrapper = mount(BrandLogo);
    const svg = wrapper.find('svg');

    expect(svg.exists()).toBe(true);
    expect(svg.classes()).toContain('brand-logo--tile');
    expect(svg.classes()).toContain('size-8');
    expect(svg.attributes('aria-hidden')).toBe('true');
    expect(svg.attributes('role')).toBeUndefined();
    expect(wrapper.find('rect.brand-logo__tile').exists()).toBe(true);
  });

  it('renders mark and monochrome variants without outer tile frame', () => {
    const markWrapper = mount(BrandLogo, {
      props: { variant: 'mark', size: 'lg' },
    });
    expect(markWrapper.find('svg').classes()).toContain('brand-logo--mark');
    expect(markWrapper.find('svg').classes()).toContain('size-14');
    expect(markWrapper.find('rect.brand-logo__tile').exists()).toBe(false);
    expect(markWrapper.find('.brand-logo__accent-mark').exists()).toBe(true);

    const monoWrapper = mount(BrandLogo, {
      props: { variant: 'monochrome', size: 'xs' },
    });
    expect(monoWrapper.find('svg').classes()).toContain('brand-logo--monochrome');
    expect(monoWrapper.find('svg').classes()).toContain('size-6');
    expect(monoWrapper.findAll('.brand-logo__stroke-mono').length).toBeGreaterThanOrEqual(5);
  });

  it('exposes role=img and aria-label when decorative is false', () => {
    const wrapper = mount(BrandLogo, {
      props: { decorative: false, label: 'kk-life 品牌标志', size: 'xl' },
    });
    const svg = wrapper.find('svg');

    expect(svg.classes()).toContain('size-16');
    expect(svg.attributes('aria-hidden')).toBeUndefined();
    expect(svg.attributes('role')).toBe('img');
    expect(svg.attributes('aria-label')).toBe('kk-life 品牌标志');
  });
});
