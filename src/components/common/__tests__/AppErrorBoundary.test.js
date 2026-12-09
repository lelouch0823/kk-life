import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import { h, ref } from 'vue';
import AppErrorBoundary from '@/components/common/AppErrorBoundary.vue';

describe('AppErrorBoundary', () => {
  it('renders fallback when child throws and allows recover', async () => {
    let shouldThrow = true;
    const CrashChild = {
      name: 'CrashChild',
      setup() {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error('boom');
        }
        return () => h('div', { 'data-testid': 'safe-child' }, 'safe');
      },
    };

    const Host = {
      components: { AppErrorBoundary, CrashChild },
      template: '<AppErrorBoundary><CrashChild /></AppErrorBoundary>',
    };

    const wrapper = mount(Host);
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-testid="error-fallback"]').exists()).toBe(true);

    await wrapper.get('[data-testid="retry-action"]').trigger('click');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-testid="safe-child"]').exists()).toBe(true);
  });

  it('resets error state automatically when resetKey changes and supports custom backText', async () => {
    let shouldThrow = true;
    const CrashOnceChild = {
      name: 'CrashOnceChild',
      setup() {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error('route boom');
        }
        return () => h('div', { 'data-testid': 'recovered-view' }, 'ok');
      },
    };

    const resetKey = ref('/admin/orders');
    const Host = {
      components: { AppErrorBoundary, CrashOnceChild },
      setup() {
        return { resetKey };
      },
      template:
        '<AppErrorBoundary :reset-key="resetKey" back-text="返回工作台"><CrashOnceChild /></AppErrorBoundary>',
    };

    const wrapper = mount(Host);
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-testid="error-fallback"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="back-action"]').text()).toContain('返回工作台');

    resetKey.value = '/admin/dashboard';
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-testid="error-fallback"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="recovered-view"]').exists()).toBe(true);
  });
});
