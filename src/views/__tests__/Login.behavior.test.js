import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import Login from '../Login.vue';
import { resetTurnstileConfigPrefetch } from '@/utils/turnstile';

const mocks = vi.hoisted(() => ({
  addToast: vi.fn(),
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  currentRoute: { value: { query: {} } },
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key) => {
      const map = {
        'auth.welcome': 'Welcome back',
        'auth.subtitle': 'Sign in to continue',
        'auth.username': 'Username',
        'auth.password': 'Password',
        'auth.usernamePlaceholder': 'Enter username',
        'auth.passwordPlaceholder': 'Enter password',
        'auth.loginButton': 'Sign in',
        'auth.loggingIn': 'Signing in',
        'auth.verifying': 'Verifying...',
        'auth.loginSuccess': 'Login success',
        'auth.preparingWorkspace': 'Preparing workspace',
        'auth.inputRequired': 'Username and password are required',
        'auth.loginFailed': 'Login failed',
        'common.invalidCredentials': 'Invalid credentials',
      };
      return map[key] || key;
    },
  }),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({
    push: mocks.routerPush,
    replace: mocks.routerReplace,
    currentRoute: mocks.currentRoute,
  }),
}));

describe('Login view behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    resetTurnstileConfigPrefetch();
    mocks.currentRoute.value = { query: {} };
    document.documentElement.className = '';
    delete window.turnstile;
    delete window.onTurnstileSuccess;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetTurnstileConfigPrefetch();
    delete window.turnstile;
    delete window.onTurnstileSuccess;
  });

  function createWrapper() {
    return mount(Login, {
      global: {
        stubs: {
          transition: false,
          AppIcon: {
            props: ['name'],
            template: '<i :data-icon="name" />',
          },
          AppButton: {
            props: ['type', 'text', 'disabled', 'loading', 'variant', 'block', 'size'],
            emits: ['click'],
            template: `
              <button :type="type || 'button'" :disabled="disabled" @click="$emit('click')">
                {{ text }}<slot name="icon-left" /><slot />
              </button>
            `,
          },
          AppInput: {
            props: ['modelValue', 'label', 'type', 'required', 'autocomplete', 'placeholder'],
            emits: ['update:modelValue', 'keyup.enter'],
            template: `
              <label>
                <span>{{ label }}</span>
                <slot name="prepend" />
                <input
                  :data-label="label"
                  :type="type || 'text'"
                  :autocomplete="autocomplete"
                  :placeholder="placeholder"
                  :value="modelValue"
                  @input="$emit('update:modelValue', $event.target.value)"
                  @keyup.enter="$emit('keyup.enter')"
                />
                <slot name="append" />
              </label>
            `,
          },
        },
      },
    });
  }

  it('blocks submission when username or password is missing', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { enabled: false } }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = createWrapper();
    await flushPromises();

    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    expect(mocks.addToast).toHaveBeenCalledWith({
      message: 'Username and password are required',
      type: 'warning',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('submits credentials and redirects to the requested page on success', async () => {
    mocks.currentRoute.value = { query: { redirect: '/orders' } };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { enabled: false } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = createWrapper();
    await flushPromises();

    const inputs = wrapper.findAll('input');
    await inputs[0].setValue('admin');
    await inputs[1].setValue('secret');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/v1/auth/login',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
      })
    );
    const loginHeaders = new Headers(fetchMock.mock.calls[1][1].headers);
    expect(loginHeaders.get('Content-Type')).toBe('application/json');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      username: 'admin',
      password: 'secret',
      turnstileToken: '',
    });
    expect(mocks.addToast).toHaveBeenCalledWith({ message: 'Login success', type: 'success' });

    await vi.advanceTimersByTimeAsync(800);

    expect(mocks.routerReplace).toHaveBeenCalledWith('/orders');
  });

  it('rejects /login and /change-password self-redirects after login', async () => {
    mocks.currentRoute.value = { query: { redirect: '/login?reason=expired' } };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { enabled: false } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: { id: 'u1', capabilities: { canAccessAdmin: true, canAccessSales: false } },
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = createWrapper();
    await flushPromises();

    const inputs = wrapper.findAll('input');
    await inputs[0].setValue('admin');
    await inputs[1].setValue('secret');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    await vi.advanceTimersByTimeAsync(800);

    expect(mocks.routerReplace).toHaveBeenCalledWith('/admin/dashboard');
  });

  it('resets turnstile and shows an error toast when login fails without touching window.onTurnstileSuccess', async () => {
    let capturedOptions = null;
    const turnstile = {
      render: vi.fn((_el, options) => {
        capturedOptions = options;
        return 'widget-login-1';
      }),
      reset: vi.fn(),
      remove: vi.fn(),
    };
    window.turnstile = turnstile;

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { enabled: true, siteKey: 'site-key-1' } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ success: false, message: 'Bad credentials' }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = createWrapper();
    await flushPromises();

    expect(window.onTurnstileSuccess).toBeUndefined();
    capturedOptions.callback('token-123');
    await flushPromises();

    const inputs = wrapper.findAll('input');
    await inputs[0].setValue('admin');
    await inputs[1].setValue('wrong');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    expect(turnstile.reset).toHaveBeenCalledWith('widget-login-1');
    expect(mocks.addToast).toHaveBeenCalledWith({ message: 'Bad credentials', type: 'error' });
    expect(mocks.routerReplace).not.toHaveBeenCalled();
  });

  it('loads turnstile config, detects dark theme, and renders the widget', async () => {
    document.documentElement.classList.add('dark');
    const turnstile = {
      render: vi.fn(),
      reset: vi.fn(),
    };
    window.turnstile = turnstile;

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { enabled: true, siteKey: 'site-key-2' } }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = createWrapper();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(100);
    await flushPromises();

    expect(wrapper.find('.cf-turnstile').exists()).toBe(true);
    expect(wrapper.find('.cf-turnstile').attributes('data-theme')).toBe('dark');
    expect(turnstile.render).toHaveBeenCalledWith(
      expect.any(HTMLDivElement),
      expect.objectContaining({
        sitekey: 'site-key-2',
        callback: expect.any(Function),
      })
    );
  });

  it('never registers global window.onTurnstileSuccess and cancels redirect timer on unmount', async () => {
    let capturedOptions = null;
    window.turnstile = {
      render: vi.fn((_el, options) => {
        capturedOptions = options;
        return 'widget-unmount-1';
      }),
      reset: vi.fn(),
      remove: vi.fn(),
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { enabled: true, siteKey: 'site-key-3' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = createWrapper();
    await flushPromises();

    expect(window.onTurnstileSuccess).toBeUndefined();
    capturedOptions.callback('token-unmount');
    await flushPromises();

    const inputs = wrapper.findAll('input');
    await inputs[0].setValue('admin');
    await inputs[1].setValue('secret');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    wrapper.unmount();

    expect(window.onTurnstileSuccess).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10000);
    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(mocks.routerPush).not.toHaveBeenCalled();
  });

  it('renders turnstile immediately without waiting for poll interval and removes widget on unmount', async () => {
    const turnstile = {
      render: vi.fn().mockReturnValue('widget-immediate-1'),
      reset: vi.fn(),
      remove: vi.fn(),
    };
    window.turnstile = turnstile;

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { enabled: true, siteKey: 'site-key-fast' } }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = createWrapper();
    await flushPromises();

    expect(turnstile.render).toHaveBeenCalledTimes(1);
    expect(turnstile.render).toHaveBeenCalledWith(
      expect.any(HTMLDivElement),
      expect.objectContaining({
        sitekey: 'site-key-fast',
        theme: 'light',
        callback: expect.any(Function),
        'expired-callback': expect.any(Function),
        'error-callback': expect.any(Function),
      })
    );

    const renderOptions = turnstile.render.mock.calls[0][1];
    renderOptions.callback('fresh-token');
    renderOptions['expired-callback']();
    expect(turnstile.reset).toHaveBeenCalledWith('widget-immediate-1');

    wrapper.unmount();
    expect(turnstile.remove).toHaveBeenCalledWith('widget-immediate-1');
  });

  it('exposes accessible alert error region, shows session expired notice, and unlocks submit on Turnstile error', async () => {
    mocks.currentRoute.value = { query: { redirect: '/sales/orders', reason: 'expired' } };
    let capturedOptions = null;
    window.turnstile = {
      render: vi.fn((_el, options) => {
        capturedOptions = options;
        return 'widget-err-1';
      }),
      reset: vi.fn(),
      remove: vi.fn(),
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { enabled: true, siteKey: 'site-key-err' } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ success: false, error: 'Invalid credentials' }),
      });
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = createWrapper();
    await flushPromises();

    expect(wrapper.find('[data-testid="login-session-notice"]').exists()).toBe(true);
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined();

    capturedOptions['error-callback']('300010');
    await flushPromises();
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeUndefined();

    const inputs = wrapper.findAll('input');
    await inputs[0].setValue('sales1');
    await inputs[1].setValue('wrong');
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();

    const alert = wrapper.find('[data-testid="login-error"]');
    expect(alert.exists()).toBe(true);
    expect(alert.attributes('role')).toBe('alert');
    expect(alert.attributes('aria-live')).toBe('assertive');

    wrapper.unmount();
  });

  it('unlocks submit after post-render verification timeout and supports manual widget retry', async () => {
    let renderCount = 0;
    const turnstile = {
      render: vi.fn(() => `widget-retry-${++renderCount}`),
      reset: vi.fn(),
      remove: vi.fn(),
    };
    window.turnstile = turnstile;

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { enabled: true, siteKey: 'site-key-timeout' } }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const wrapper = createWrapper();
    await flushPromises();

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/turnstile/verify?scope=login',
      expect.any(Object)
    );
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined();

    await vi.advanceTimersByTimeAsync(15000);
    await flushPromises();

    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeUndefined();
    const retryBtn = wrapper.find('[data-testid="turnstile-retry-btn"]');
    expect(retryBtn.exists()).toBe(true);

    await retryBtn.trigger('click');
    await flushPromises();

    expect(turnstile.remove).toHaveBeenCalledWith('widget-retry-1');
    expect(turnstile.render).toHaveBeenCalledTimes(2);
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined();

    wrapper.unmount();
  });
});
