import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import NotificationSettings from '../NotificationSettings.vue';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  saveSettings: vi.fn(),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (_key, fallback) => (typeof fallback === 'string' ? fallback : _key),
  }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({ authFetch: mocks.authFetch }),
}));

vi.mock('@/composables/useSettingsBatchSave', async () => {
  const { ref } = await import('vue');
  return {
    useSettingsBatchSave: () => ({
      saving: ref(false),
      saveSettings: mocks.saveSettings,
    }),
  };
});

describe('NotificationSettings AppSwitch and input a11y', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.saveSettings.mockResolvedValue({ ok: true });
    mocks.authFetch.mockResolvedValue({
      json: async () => ({
        success: true,
        data: {
          notifications: {
            NOTIFY_WEBHOOK_WECHAT_WORK_URL: 'https://qyapi.weixin.qq.com/hook',
            NOTIFY_WEBHOOK_WECHAT_WORK_ENABLED: 'true',
            NOTIFY_WEBHOOK_DINGTALK_URL: '',
            NOTIFY_WEBHOOK_DINGTALK_ENABLED: 'false',
          },
          email: {
            EMAIL_ENABLED: 'true',
            EMAIL_FROM: 'noreply@example.com',
          },
        },
      }),
    });
  });

  it('renders 5 AppSwitch role="switch" controls with zero raw checkbox switches and accessible names on all inputs', async () => {
    const wrapper = mount(NotificationSettings, {
      global: {
        stubs: {
          SettingsSection: {
            template: '<section><slot /><slot name="footer" /></section>',
          },
          AppCard: { template: '<div><slot /></div>' },
          AppIcon: true,
        },
      },
    });

    await flushPromises();

    // 5 个渠道/邮件开关均已迁移至 AppSwitch（role="switch"），无原生 checkbox
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(0);
    const switches = wrapper.findAll('[role="switch"]');
    expect(switches).toHaveLength(5);
    expect(switches[0].attributes('aria-checked')).toBe('true');
    expect(switches[1].attributes('aria-checked')).toBe('false');
    expect(switches[4].attributes('aria-checked')).toBe('true');

    // 所有 4 个 URL 输入框均有明确 aria-label，发件人地址通过 <label for> 关联
    const urlInputs = wrapper.findAll('input[type="url"]');
    expect(urlInputs).toHaveLength(4);
    for (const input of urlInputs) {
      expect(input.attributes('aria-label')).toBeTruthy();
    }

    const emailInput = wrapper.get('input[type="email"]');
    const emailId = emailInput.attributes('id');
    expect(emailId).toBeTruthy();
    expect(wrapper.find(`label[for="${emailId}"]`).exists()).toBe(true);
  });
});
