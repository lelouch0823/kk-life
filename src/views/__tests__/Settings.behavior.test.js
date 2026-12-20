import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { computed, defineComponent, inject } from 'vue';
import Settings from '../Settings.vue';
import { SETTINGS_DIRTY_REGISTRY_KEY } from '@/composables/useSettingsForm';

const mocks = vi.hoisted(() => ({
  route: null,
  routerReplace: vi.fn(),
  beforeRouteLeaveHook: null,
}));

vi.mock('vue-router', async () => {
  const { reactive } = await import('vue');
  const route = reactive({ path: '/admin/settings', query: {} });
  mocks.route = route;
  return {
    useRoute: () => route,
    useRouter: () => ({ replace: mocks.routerReplace }),
    onBeforeRouteLeave: (cb) => {
      mocks.beforeRouteLeaveHook = cb;
    },
  };
});

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_key, fallback) => fallback || _key }),
}));

const DirtyCapableTab = defineComponent({
  name: 'AISettings',
  setup() {
    const registry = inject(SETTINGS_DIRTY_REGISTRY_KEY, null);
    return { registry };
  },
  template: '<div data-testid="tab-content">AI Settings</div>',
});

describe('Settings view behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.route.path = '/admin/settings';
    mocks.route.query = {};
    mocks.beforeRouteLeaveHook = null;
  });

  function createWrapper() {
    return mount(Settings, {
      global: {
        stubs: {
          SettingsLayout: {
            props: ['title', 'description'],
            template: `
              <section>
                <h1 data-testid="title">{{ title }}</h1>
                <p data-testid="description">{{ description }}</p>
                <slot name="sidebar" />
                <slot />
              </section>
            `,
          },
          SettingsSidebar: {
            props: ['currentTab', 'items'],
            template: `
              <nav>
                <button
                  v-for="item in items"
                  :key="item.id"
                  :data-tab="item.id"
                  @click="$emit('update:currentTab', item.id)"
                >
                  {{ item.label }}<span v-if="item.badge"> {{ item.badge }}</span>
                </button>
              </nav>
            `,
          },
          ConfirmDialog: {
            name: 'ConfirmDialog',
            props: ['modelValue', 'title', 'message', 'confirmText'],
            emits: ['update:modelValue', 'confirm'],
            template: `
              <div v-if="modelValue" data-testid="unsaved-confirm-dialog">
                <button data-testid="confirm-leave" @click="$emit('confirm'); $emit('update:modelValue', false)">confirm</button>
                <button data-testid="cancel-leave" @click="$emit('update:modelValue', false)">cancel</button>
              </div>
            `,
          },
          AISettings: DirtyCapableTab,
          WatermarkSettings: {
            template: '<div data-testid="tab-content">Watermark Settings</div>',
          },
          BackupSettings: { template: '<div data-testid="tab-content">System Backups</div>' },
        },
      },
    });
  }

  it('shows AI settings by default', () => {
    const wrapper = createWrapper();

    expect(wrapper.get('[data-testid="title"]').text()).toBe('AI Configuration');
    expect(wrapper.get('[data-testid="description"]').text()).toBe(
      'Manage API keys and model preferences for the AI assistant.'
    );
    expect(wrapper.get('[data-testid="tab-content"]').text()).toBe('AI Settings');
    expect(wrapper.text()).toContain('New');
  });

  it('switches to watermark and backup tabs through sidebar updates', async () => {
    const wrapper = createWrapper();
    const buttons = wrapper.findAll('button');

    await buttons[1].trigger('click');
    expect(wrapper.get('[data-testid="title"]').text()).toBe('Watermark Settings');
    expect(wrapper.get('[data-testid="description"]').text()).toBe(
      'Configure global text watermark applied to uploaded images.'
    );
    expect(wrapper.get('[data-testid="tab-content"]').text()).toBe('Watermark Settings');

    await buttons[5].trigger('click');
    expect(wrapper.get('[data-testid="title"]').text()).toBe('System Backups');
    expect(wrapper.get('[data-testid="description"]').text()).toBe(
      'Create and download full system backups including database and stored files.'
    );
    expect(wrapper.get('[data-testid="tab-content"]').text()).toBe('System Backups');
  });

  it('uses built-in async ConfirmDialog instead of window.confirm on dirty route leave', async () => {
    const windowConfirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const wrapper = createWrapper();
    const aiTab = wrapper.findComponent(DirtyCapableTab);
    aiTab.vm.registry.register('ai', computed(() => true));

    expect(typeof mocks.beforeRouteLeaveHook).toBe('function');

    // 取消离开 -> 返回 false，绝不调用 window.confirm
    const leaveCancelPromise = mocks.beforeRouteLeaveHook();
    await flushPromises();
    expect(windowConfirmSpy).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="unsaved-confirm-dialog"]').exists()).toBe(true);

    await wrapper.get('[data-testid="cancel-leave"]').trigger('click');
    expect(await leaveCancelPromise).toBe(false);

    // 确认放弃并离开 -> 返回 true
    const leaveConfirmPromise = mocks.beforeRouteLeaveHook();
    await flushPromises();
    await wrapper.get('[data-testid="confirm-leave"]').trigger('click');
    expect(await leaveConfirmPromise).toBe(true);
    expect(windowConfirmSpy).not.toHaveBeenCalled();
    windowConfirmSpy.mockRestore();
  });

  it('isolates ?tab= route query when route path leaves /admin/settings (Keep-Alive double lock)', async () => {
    const wrapper = createWrapper();
    await flushPromises();
    mocks.routerReplace.mockClear();

    // 切离设置页后，其他路由出现 ?tab=webhooks 不应污染 Settings 状态，也不应触发 router.replace
    mocks.route.path = '/admin/orders';
    mocks.route.query = { tab: 'webhooks' };
    await flushPromises();

    expect(wrapper.get('[data-testid="title"]').text()).toBe('AI Configuration');
    expect(mocks.routerReplace).not.toHaveBeenCalled();
  });
});
