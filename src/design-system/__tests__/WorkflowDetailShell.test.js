import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import WorkflowDetailShell from '../patterns/WorkflowDetailShell.vue';

describe('WorkflowDetailShell', () => {
  it('expands main column to full 12 columns when aside slot is absent and keeps min-w-0 guards', () => {
    const wrapper = mount(WorkflowDetailShell, {
      props: { title: 'Order Detail', description: 'Workflow overview' },
      slots: {
        default: '<div data-testid="main-content">Body</div>',
      },
    });

    const mainCol = wrapper.get('[data-testid="main-content"]').element.parentElement;
    expect(mainCol?.classList.contains('xl:col-span-12')).toBe(true);
    expect(mainCol?.classList.contains('min-w-0')).toBe(true);
    expect(wrapper.find('aside').exists()).toBe(false);
  });

  it('uses 8/4 split layout when aside slot is provided and forwards title/description/actions slots', () => {
    const wrapper = mount(WorkflowDetailShell, {
      slots: {
        title: '<span data-testid="slot-title">Custom Title</span>',
        description: '<span data-testid="slot-desc">Custom Desc</span>',
        actions: '<button data-testid="slot-action">Save</button>',
        default: '<div data-testid="main-content">Body</div>',
        aside: '<div data-testid="aside-content">Aside</div>',
      },
    });

    expect(wrapper.get('[data-testid="slot-title"]').text()).toBe('Custom Title');
    expect(wrapper.get('[data-testid="slot-desc"]').text()).toBe('Custom Desc');
    expect(wrapper.get('[data-testid="slot-action"]').text()).toBe('Save');

    const mainCol = wrapper.get('[data-testid="main-content"]').element.parentElement;
    expect(mainCol?.classList.contains('xl:col-span-8')).toBe(true);
    expect(wrapper.get('aside').classes()).toContain('xl:col-span-4');
    expect(wrapper.get('aside').classes()).toContain('min-w-0');
  });
});
