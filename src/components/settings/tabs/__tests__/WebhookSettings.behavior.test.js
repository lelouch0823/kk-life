import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  addToast: vi.fn(),
}));

const EVENT_DISPLAY_LABELS = {
  'eventDisplay.domainEvents.purchase_receipt_recorded': '采购收货已登记',
  'eventDisplay.domainEvents.file_uploaded': '文件已上传',
  'eventDisplay.domainEvents.purchase_order_created': '采购单已创建',
  'eventDisplay.consumers.webhook': 'Webhook',
  'eventDisplay.consumers.notification': '通知',
  'eventDisplay.consumerStatuses.published': '已完成',
  'eventDisplay.consumerStatuses.failed': '失败',
  'eventDisplay.backupRestoreStatuses.completed': '已完成',
  'eventDisplay.misc.eventSuffix': '事件',
};

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => EVENT_DISPLAY_LABELS[key] ?? fallback ?? key,
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({ authFetch: mocks.authFetch }),
}));

describe('WebhookSettings behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authFetch.mockImplementation(async (url) => {
      if (url === '/api/manage/webhooks') {
        return {
          json: async () => ({
            success: true,
            data: [
              {
                id: 'wh-1',
                url: 'https://example.com/hook',
                enabled: true,
                events: ['purchase_receipt_recorded', 'file_uploaded'],
              },
            ],
          }),
        };
      }

      if (String(url).startsWith('/api/manage/webhooks/logs?')) {
        return {
          json: async () => ({
            success: true,
            data: {
              items: [
                {
                  id: 'log-1',
                  event: 'purchase_receipt_recorded',
                  success: false,
                  status_code: 500,
                  duration_ms: 25,
                  created_at: '2026-04-13T08:00:00.000Z',
                  attempt_number: 1,
                  response: 'delivery failed',
                },
              ],
              total: 1,
            },
          }),
        };
      }

      return { json: async () => ({ success: true }) };
    });
  });

  it('renders webhook subscriptions and delivery logs with friendly event labels', async () => {
    const module = await import('../WebhookSettings.vue');
    const WebhookSettings = module.default;

    const wrapper = mount(WebhookSettings, {
      global: {
        stubs: {
          SettingsSection: {
            props: ['title', 'description'],
            template: `
              <section>
                <h2>{{ title }}</h2>
                <p>{{ description }}</p>
                <slot name="action" />
                <slot />
              </section>
            `,
          },
          AppButton: {
            props: ['loading', 'variant', 'size', 'disabled'],
            emits: ['click'],
            template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
          },
          AppIcon: { template: '<i />' },
        },
      },
    });

    await flushPromises();

    const text = wrapper.text();

    expect(text).toContain('采购收货已登记');
    expect(text).toContain('文件已上传');
    expect(text).not.toContain('purchase_receipt_recorded');
    expect(text).not.toContain('file_uploaded');
  });

  it('uses shared Pagination primitive for multi-page logs and object-style addToast on errors', async () => {
    mocks.authFetch.mockImplementation(async (url) => {
      if (url === '/api/manage/webhooks') {
        return { json: async () => ({ success: false, error: '加载失败' }) };
      }
      if (String(url).startsWith('/api/manage/webhooks/logs?')) {
        return {
          json: async () => ({
            success: true,
            data: {
              items: [
                {
                  id: 'log-1',
                  event: 'purchase_receipt_recorded',
                  success: true,
                  status_code: 200,
                  duration_ms: 10,
                  created_at: '2026-04-13T08:00:00.000Z',
                  attempt_number: 1,
                },
              ],
              total: 45,
            },
          }),
        };
      }
      return { json: async () => ({ success: true }) };
    });

    const module = await import('../WebhookSettings.vue');
    const WebhookSettings = module.default;

    const wrapper = mount(WebhookSettings, {
      global: {
        stubs: {
          SettingsSection: { template: '<section><slot name="action" /><slot /></section>' },
          AppButton: { template: '<button><slot /></button>' },
          AppIcon: { template: '<i />' },
        },
      },
    });

    await flushPromises();

    const pagination = wrapper.findComponent({ name: 'Pagination' });
    expect(pagination.exists()).toBe(true);
    expect(pagination.props('totalPages')).toBe(3);

    // 验证测试发送失败时使用对象式 addToast({ message, type })
    mocks.authFetch.mockResolvedValueOnce({
      json: async () => ({ success: false, error: '目标拒绝连接' }),
    });
    await wrapper.vm.testWebhook('wh-1');
    expect(mocks.addToast).toHaveBeenCalledWith({
      message: '目标拒绝连接',
      type: 'error',
    });
  });
});
