import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import OrderLogin from '@/components/order/OrderLogin.vue';
import { resetTurnstileConfigPrefetch } from '@/utils/turnstile';

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key, fallback) => fallback || key }),
}));

vi.mock('@/utils/http-core', () => ({
  request: mocks.request,
}));

function mockTurnstileConfig(data) {
  mocks.request.mockResolvedValue({
    json: async () => ({
      success: true,
      data,
    }),
  });
}

describe('OrderLogin Turnstile integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetTurnstileConfigPrefetch();
    document.documentElement.classList.remove('dark');
    delete window.turnstile;
  });

  afterEach(() => {
    delete window.turnstile;
  });

  it('fetches login-scoped Turnstile config, renders widget, passes turnstileToken, and resets on failure', async () => {
    let capturedOptions = null;
    const turnstile = {
      render: vi.fn((_el, options) => {
        capturedOptions = options;
        return 'sales-widget-1';
      }),
      reset: vi.fn(),
      remove: vi.fn(),
    };
    window.turnstile = turnstile;
    mockTurnstileConfig({ enabled: true, siteKey: 'site-key-sales', isAdmin: false });

    const onSubmit = vi.fn().mockResolvedValue(false);
    const wrapper = mount(OrderLogin, {
      props: { onSubmit },
      global: { stubs: { AppIcon: true } },
    });

    await flushPromises();

    expect(mocks.request).toHaveBeenCalledWith('/api/turnstile/verify?scope=login');
    expect(wrapper.find('.cf-turnstile').exists()).toBe(true);
    expect(turnstile.render).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({ sitekey: 'site-key-sales', theme: 'light' })
    );

    await wrapper.find('#sales-login-username').setValue('jojo');
    await wrapper.find('#sales-login-password').setValue('000000');

    // 未完成人机校验前不可提交
    const submitBtn = wrapper.find('button[type="submit"]');
    expect(submitBtn.attributes('disabled')).toBeDefined();

    // 完成 Turnstile 回调后放行并透传 token
    capturedOptions.callback('cf-token-abc');
    await flushPromises();
    expect(submitBtn.attributes('disabled')).toBeUndefined();

    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(onSubmit).toHaveBeenCalledWith({
      username: 'jojo',
      password: '000000',
      turnstileToken: 'cf-token-abc',
    });
    // 单次令牌提交失败后自动重置，避免重放报错
    expect(turnstile.reset).toHaveBeenCalledWith('sales-widget-1');

    wrapper.unmount();
    expect(turnstile.remove).toHaveBeenCalledWith('sales-widget-1');
  });

  it('allows login without widget when Turnstile is disabled', async () => {
    mockTurnstileConfig({ enabled: false, siteKey: null, isAdmin: false });
    const onSubmit = vi.fn().mockResolvedValue(true);

    const wrapper = mount(OrderLogin, {
      props: { onSubmit },
      global: { stubs: { AppIcon: true } },
    });

    await flushPromises();

    expect(wrapper.find('.cf-turnstile').exists()).toBe(false);
    await wrapper.find('#sales-login-username').setValue('jojo');
    await wrapper.find('#sales-login-password').setValue('000000');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(onSubmit).toHaveBeenCalledWith({
      username: 'jojo',
      password: '000000',
    });
  });

  it('shows warning and unlocks submit when Turnstile widget reports error', async () => {
    let capturedOptions = null;
    window.turnstile = {
      render: vi.fn((_el, options) => {
        capturedOptions = options;
        return 'sales-widget-err';
      }),
      reset: vi.fn(),
      remove: vi.fn(),
    };
    mockTurnstileConfig({ enabled: true, siteKey: 'site-key-sales', isAdmin: false });

    const wrapper = mount(OrderLogin, {
      props: { onSubmit: vi.fn().mockResolvedValue(false) },
      global: { stubs: { AppIcon: true } },
    });

    await flushPromises();
    await wrapper.find('#sales-login-username').setValue('jojo');
    await wrapper.find('#sales-login-password').setValue('000000');

    capturedOptions['error-callback']('300010');
    await flushPromises();

    expect(wrapper.text()).toContain('auth.turnstileLoadFailed');
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });
});
