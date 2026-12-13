import { describe, it, expect, vi, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { getStatusHexColor } from '@/utils/status';
import StatusChartModal from '@/components/order/StatusChartModal.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_k, fallback) => fallback || _k }),
}));

describe('StatusChartModal & getStatusHexColor canvas color resolution', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('style');
  });

  it('resolves status canvas colors to real hex/rgb values rather than raw CSS var()', () => {
    document.documentElement.style.setProperty('--color-warning', '#f59e0b');
    document.documentElement.style.setProperty('--color-success', '#10b981');

    const pendingColor = getStatusHexColor('pending');
    const fulfilledColor = getStatusHexColor('fulfilled');
    const voidColor = getStatusHexColor('void');

    expect(pendingColor).not.toContain('var(');
    expect(fulfilledColor).not.toContain('var(');
    expect(voidColor).not.toContain('var(');
    expect(pendingColor).toBe('#f59e0b');
    expect(fulfilledColor).toBe('#10b981');
  });

  it('passes real Canvas-compatible colors to AppChart in StatusChartModal', () => {
    document.documentElement.style.setProperty('--color-warning', '#f59e0b');
    document.documentElement.style.setProperty('--color-info', '#3b82f6');

    let capturedConfig = null;
    const wrapper = mount(StatusChartModal, {
      props: {
        modelValue: true,
        distribution: { pending: 4, confirmed: 7 },
      },
      global: {
        stubs: {
          Modal: {
            props: ['modelValue', 'title'],
            template: '<div v-if="modelValue"><slot /></div>',
          },
          AppChart: {
            props: ['config', 'empty'],
            setup(props) {
              capturedConfig = typeof props.config === 'function' ? props.config() : props.config;
              return {};
            },
            template: '<div data-testid="mock-app-chart" />',
          },
        },
      },
    });

    expect(wrapper.find('[data-testid="mock-app-chart"]').exists()).toBe(true);
    expect(capturedConfig?.type).toBe('pie');
    const bgColors = capturedConfig?.data?.datasets?.[0]?.backgroundColor || [];
    expect(bgColors).toHaveLength(2);
    for (const color of bgColors) {
      expect(String(color)).not.toContain('var(');
      expect(String(color)).toMatch(/^(#|rgba?\()/);
    }
  });
});
