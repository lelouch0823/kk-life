import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import DashboardShell from '../patterns/DashboardShell.vue';

describe('DashboardShell', () => {
  it('renders header, summary, main, and secondary regions through slots', () => {
    const wrapper = mount(DashboardShell, {
      props: {
        title: 'Dashboard',
        description: 'Overview',
      },
      slots: {
        actions: '<button>Refresh</button>',
        summary: '<div data-testid="summary">Summary</div>',
        main: '<div data-testid="main">Main</div>',
        secondary: '<div data-testid="secondary">Secondary</div>',
      },
    });

    expect(wrapper.text()).toContain('Dashboard');
    expect(wrapper.text()).toContain('Overview');
    expect(wrapper.get('[data-testid="summary"]').text()).toBe('Summary');
    expect(wrapper.get('[data-testid="main"]').text()).toBe('Main');
    expect(wrapper.get('[data-testid="secondary"]').text()).toBe('Secondary');
  });

  it('keeps main slot in a clean full-width min-w-0 wrapper without redundant single-column 12-col nesting', () => {
    const wrapper = mount(DashboardShell, {
      slots: {
        title: '<span data-testid="custom-title">Custom Title</span>',
        main: '<div data-testid="main">Main</div>',
      },
    });

    expect(wrapper.get('[data-testid="custom-title"]').text()).toBe('Custom Title');
    const mainParent = wrapper.get('[data-testid="main"]').element.parentElement;
    expect(mainParent?.classList.contains('min-w-0')).toBe(true);
    expect(wrapper.find('.lg\\:grid-cols-12').exists()).toBe(false);
  });
});
