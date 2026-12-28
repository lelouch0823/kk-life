import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import SettingsSection from '../SettingsSection.vue';

const mountSection = (props = {}, slots = {}) =>
  mount(SettingsSection, {
    props: {
      title: 'AI Configuration',
      description: 'Configure the assistant',
      ...props,
    },
    slots: {
      default: '<div data-testid="section-body">Body</div>',
      ...slots,
    },
    global: {
      stubs: { AppIcon: true },
    },
  });

describe('SettingsSection', () => {
  it('renders the title and description header by default', () => {
    const wrapper = mountSection();

    expect(wrapper.text()).toContain('AI Configuration');
    expect(wrapper.text()).toContain('Configure the assistant');
    expect(wrapper.find('[data-testid="section-body"]').exists()).toBe(true);
  });

  it('hides the duplicate page header when hideHeader is enabled but keeps action slot', () => {
    const wrapper = mountSection(
      { hideHeader: true },
      { action: '<button data-testid="section-action">Save</button>' }
    );

    expect(wrapper.text()).not.toContain('AI Configuration');
    expect(wrapper.find('[data-testid="section-action"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="section-body"]').exists()).toBe(true);
  });
});
