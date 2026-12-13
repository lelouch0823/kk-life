import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import ToastContainer from '../ToastContainer.vue';
import { useToast } from '@/composables/useToast';

describe('ToastContainer responsive layout & accessibility', () => {
  let wrapper;

  beforeEach(() => {
    const { toasts } = useToast();
    toasts.value = [];
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    const { toasts } = useToast();
    toasts.value = [];
  });

  it('uses mobile top-center dark pill styling and preserves desktop top-right card classes', async () => {
    wrapper = mount(ToastContainer, {
      attachTo: document.body,
      global: {
        stubs: {
          Teleport: true,
        },
      },
    });

    const { addToast } = useToast();
    addToast({ message: '已保存到列表', type: 'success', duration: 0 });
    addToast({ message: '保存失败，请检查网络连接后重试', type: 'error', duration: 0 });
    await nextTick();

    const region = wrapper.find('[role="region"]');
    expect(region.exists()).toBe(true);
    // 外层容器不重复挂 aria-live，避免与内部 role="status"/"alert" 双重播报
    expect(region.attributes('aria-live')).toBeUndefined();
    expect(region.classes()).toContain('items-center');
    expect(region.classes()).toContain('sm:items-end');
    expect(region.classes()).toContain('sm:right-4');

    const items = wrapper.findAll('.kk-toast-item');
    expect(items).toHaveLength(2);
    expect(items[0].attributes('role')).toBe('status');
    expect(items[1].attributes('role')).toBe('alert');
    expect(items[0].classes()).toContain('w-fit');
    expect(items[0].classes()).toContain('sm:max-w-xs');
    expect(items[0].find('.kk-toast-badge--success').exists()).toBe(true);
  });

  it('dismisses toast on close button click and moves focus to remaining toast', async () => {
    wrapper = mount(ToastContainer, {
      attachTo: document.body,
      global: {
        stubs: {
          Teleport: true,
        },
      },
    });

    const { addToast } = useToast();
    addToast({ message: '第一条提示', type: 'info', duration: 0 });
    addToast({ message: '第二条提示', type: 'warning', duration: 0 });
    await nextTick();

    const closeButtons = wrapper.findAll('[data-toast-close]');
    expect(closeButtons).toHaveLength(2);

    closeButtons[0].element.focus();
    await closeButtons[0].trigger('click');
    await nextTick();

    const remainingButtons = wrapper.findAll('[data-toast-close]');
    expect(remainingButtons).toHaveLength(1);
    expect(wrapper.text()).toContain('第二条提示');
    expect(document.activeElement).toBe(remainingButtons[0].element);
  });
});
