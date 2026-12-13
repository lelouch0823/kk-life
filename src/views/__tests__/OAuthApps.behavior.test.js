import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import OAuthApps from '../OAuthApps.vue';
import { AppError } from '@/utils/app-error';

const mocks = vi.hoisted(() => ({
  authFetchJson: vi.fn(),
  addToast: vi.fn(),
  copy: vi.fn().mockResolvedValue(true),
  hasPermission: vi.fn(() => true),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    authFetchJson: mocks.authFetchJson,
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    addToast: mocks.addToast,
  }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => fallback || key,
  }),
}));

vi.mock('@/composables/useClipboard', () => ({
  useClipboard: () => ({
    copy: mocks.copy,
  }),
}));

vi.mock('@/composables/useAccessControl', () => ({
  useAccessControl: () => ({
    hasPermission: mocks.hasPermission,
  }),
}));

describe('OAuthApps view behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hasPermission.mockReturnValue(true);
  });

  function createWrapper() {
    return mount(OAuthApps, {
      global: {
        stubs: {
          ManagementListShell: {
            props: ['title', 'description'],
            template: '<div><slot name="actions" /><slot name="content" /></div>',
          },
          Modal: {
            props: ['modelValue', 'title'],
            emits: ['update:modelValue'],
            template:
              '<div v-if="modelValue" data-testid="modal"><h3>{{ title }}</h3><slot /><slot name="footer" /></div>',
          },
          ConfirmDialog: {
            props: ['modelValue', 'title'],
            emits: ['update:modelValue', 'confirm'],
            template:
              '<div v-if="modelValue" data-testid="confirm-dialog"><button data-testid="confirm-btn" @click="$emit(\'confirm\')">ok</button></div>',
          },
          PermissionDeniedState: {
            props: ['title', 'description', 'requiredPermission'],
            template:
              '<div data-testid="permission-denied" :data-required-permission="requiredPermission">{{ title }}</div>',
          },
          EmptyState: {
            props: ['title', 'description'],
            template: '<div data-testid="empty-state">{{ title }}<slot name="action" /></div>',
          },
          AppButton: {
            props: ['text', 'disabled', 'loading', 'ariaLabel', 'title'],
            emits: ['click'],
            template:
              '<button :disabled="disabled" :aria-label="ariaLabel" :title="title" @click="$emit(\'click\')">{{ text }}<slot /></button>',
          },
          AppInput: {
            props: ['modelValue', 'disabled', 'label'],
            emits: ['update:modelValue'],
            template:
              '<input :disabled="disabled" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
          },
          AppIcon: { template: '<i />' },
          StatusBadge: { props: ['label'], template: '<span>{{ label }}</span>' },
        },
      },
    });
  }

  it('renders PermissionDeniedState with admin:full when clients endpoint rejects with 403', async () => {
    mocks.authFetchJson.mockRejectedValueOnce(new AppError('Forbidden', 403));

    const wrapper = createWrapper();
    await flushPromises();

    const denied = wrapper.find('[data-testid="permission-denied"]');
    expect(denied.exists()).toBe(true);
    expect(denied.attributes('data-required-permission')).toBe('admin:full');
  });

  it('normalizes hashed tokens without accessToken and supports secret regeneration', async () => {
    const client = {
      id: 'app-1',
      clientId: 'cli_001',
      name: 'ERP Connector',
      description: 'Syncs orders',
      scopes: ['read'],
      enabled: true,
      createdAt: 1700000000000,
    };

    mocks.authFetchJson
      // initial loadClients
      .mockResolvedValueOnce({
        success: true,
        data: [client],
      })
      // viewTokens -> tokens without plaintext accessToken
      .mockResolvedValueOnce({
        success: true,
        data: [
          {
            id: 'tokenhash1234567890',
            scopes: ['read'],
            expiresAt: Date.now() + 60_000,
            createdAt: Date.now(),
          },
        ],
      })
      // regenerate-secret
      .mockResolvedValueOnce({
        success: true,
        data: { clientSecret: 'sec_rotated_xyz' },
      });

    const wrapper = createWrapper();
    await flushPromises();

    expect(wrapper.text()).toContain('ERP Connector');

    // 打开令牌弹窗：即使后端未返回明文 accessToken 也不崩溃且显示安全前缀
    const tokensBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('oauth.actions.viewTokens'));
    expect(tokensBtn).toBeDefined();
    await tokensBtn.trigger('click');
    await flushPromises();

    expect(mocks.authFetchJson).toHaveBeenCalledWith('/api/manage/oauth/apps/app-1/tokens');
    expect(wrapper.text()).toContain('tok_tokenhas…');

    // 测试轮换密钥
    const regenerateBtn = wrapper
      .findAll('button')
      .find(
        (btn) =>
          btn.attributes('aria-label') === 'oauth.actions.regenerateSecret' ||
          btn.attributes('title') === 'oauth.actions.regenerateSecret'
      );
    expect(regenerateBtn).toBeDefined();
    await regenerateBtn.trigger('click');
    await flushPromises();

    await wrapper.get('[data-testid="confirm-btn"]').trigger('click');
    await flushPromises();

    expect(mocks.authFetchJson).toHaveBeenCalledWith(
      '/api/manage/oauth/apps/app-1/regenerate-secret',
      expect.objectContaining({ method: 'POST' })
    );
    expect(wrapper.text()).toContain('sec_rotated_xyz');
  });
});
