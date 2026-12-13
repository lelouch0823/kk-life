/**
 * 统一 Cloudflare Turnstile Widget 生命周期 Composable
 * @module composables/useTurnstileWidget
 *
 * 供 Login.vue 与 SpaceTurnstile.vue（经 TurnstileChallenge）共用：
 * - 统一脚本加载（含 onerror 清理死标签与强制重拉恢复）；
 * - 统一托管 callback / expired-callback / timeout-callback / error-callback；
 * - 过期或重置后自动重装超时守卫，杜绝按钮永久锁死；
 * - 主题/语言切换自动安全重渲染，组件卸载彻底释放定时器与 widget 实例。
 */
import { computed, getCurrentScope, nextTick, onScopeDispose, ref, watch, type Ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useTheme } from '@/composables/useTheme';
import { loadTurnstileScript, type TurnstileApi } from '@/utils/turnstile';

export type TurnstileWidgetStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'verified'
  | 'expired'
  | 'error';

export interface UseTurnstileWidgetOptions {
  containerRef: Ref<HTMLElement | null>;
  siteKey: Ref<string> | (() => string);
  enabled?: Ref<boolean> | (() => boolean);
  scriptTimeoutMs?: number;
  verifyTimeoutMs?: number;
  onToken?: (token: string) => void | Promise<void>;
  onError?: (reason?: string) => void;
  onExpired?: () => void;
}

export function useTurnstileWidget(options: UseTurnstileWidgetOptions) {
  const { locale } = useI18n();
  const { isDark } = useTheme();

  const status = ref<TurnstileWidgetStatus>('idle');
  const token = ref('');
  const loadFailed = ref(false);
  const errorMessage = ref('');

  let widgetId: string | number | null = null;
  let verifyTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let mountSeq = 0;
  let disposed = false;

  const resolveSiteKey = (): string =>
    typeof options.siteKey === 'function' ? options.siteKey() : options.siteKey.value;

  const resolveEnabled = (): boolean => {
    if (!options.enabled) return Boolean(resolveSiteKey());
    return typeof options.enabled === 'function' ? options.enabled() : options.enabled.value;
  };

  const turnstileTheme = computed<'dark' | 'light'>(() => {
    if (isDark?.value) return 'dark';
    if (typeof document !== 'undefined' && document.documentElement?.classList?.contains('dark')) {
      return 'dark';
    }
    return 'light';
  });

  const turnstileLanguage = computed<'en' | 'zh-cn'>(() =>
    locale?.value === 'en-US' ? 'en' : 'zh-cn'
  );

  const isWaiting = computed(
    () => resolveEnabled() && !token.value && !loadFailed.value && status.value !== 'error'
  );

  const clearVerifyTimeout = () => {
    if (verifyTimeoutTimer) {
      clearTimeout(verifyTimeoutTimer);
      verifyTimeoutTimer = null;
    }
  };

  const armVerifyTimeout = (seq: number) => {
    clearVerifyTimeout();
    const timeoutMs = options.verifyTimeoutMs ?? 15000;
    if (timeoutMs <= 0) return;
    verifyTimeoutTimer = setTimeout(() => {
      verifyTimeoutTimer = null;
      if (disposed || seq !== mountSeq) return;
      if (resolveEnabled() && !token.value) {
        status.value = 'error';
        loadFailed.value = true;
        errorMessage.value = 'timeout';
        options.onError?.('timeout');
      }
    }, timeoutMs);
  };

  const removeWidget = () => {
    if (widgetId === null || widgetId === undefined) return;
    const idToRemove = widgetId;
    widgetId = null;
    if (typeof window === 'undefined') return;
    const api = (window as unknown as { turnstile?: TurnstileApi }).turnstile;
    if (api && typeof api.remove === 'function') {
      try {
        api.remove(idToRemove);
      } catch {
        /* 卸载或重渲染阶段忽略已销毁容器异常 */
      }
    }
  };

  const reset = () => {
    token.value = '';
    if (!resolveEnabled()) return;
    if (typeof window === 'undefined') return;
    const api = (window as unknown as { turnstile?: TurnstileApi }).turnstile;
    if (api && typeof api.reset === 'function') {
      try {
        if (widgetId !== null && widgetId !== undefined) {
          api.reset(widgetId);
        } else {
          api.reset();
        }
        status.value = 'ready';
        loadFailed.value = false;
        armVerifyTimeout(mountSeq);
      } catch {
        /* ignore */
      }
    }
  };

  const mount = async (mountOptions: { forceReload?: boolean } = {}): Promise<boolean> => {
    const key = resolveSiteKey();
    if (disposed || !resolveEnabled() || !key) return false;

    const seq = ++mountSeq;
    clearVerifyTimeout();
    removeWidget();
    token.value = '';
    loadFailed.value = false;
    errorMessage.value = '';
    status.value = 'loading';

    await nextTick();
    if (disposed || seq !== mountSeq) return false;

    const container = options.containerRef.value;
    if (!container) return false;

    try {
      const api = await loadTurnstileScript({
        timeoutMs: options.scriptTimeoutMs ?? 12000,
        forceReload: mountOptions.forceReload,
      });

      if (disposed || seq !== mountSeq || !options.containerRef.value) return false;

      const renderIntoDom = () => {
        if (disposed || seq !== mountSeq || !options.containerRef.value) return;
        try {
          widgetId = api.render(options.containerRef.value, {
            sitekey: key,
            theme: turnstileTheme.value,
            language: turnstileLanguage.value,
            callback: (nextToken: string) => {
              if (disposed || seq !== mountSeq) return;
              clearVerifyTimeout();
              token.value = nextToken;
              loadFailed.value = false;
              errorMessage.value = '';
              status.value = 'verified';
              void options.onToken?.(nextToken);
            },
            'expired-callback': () => {
              if (disposed || seq !== mountSeq) return;
              token.value = '';
              status.value = 'expired';
              options.onExpired?.();
              // 过期后自动重置并重新武装超时守卫，防止永久卡死
              reset();
            },
            'timeout-callback': () => {
              if (disposed || seq !== mountSeq) return;
              clearVerifyTimeout();
              token.value = '';
              status.value = 'error';
              loadFailed.value = true;
              errorMessage.value = 'timeout';
              options.onError?.('timeout');
            },
            'error-callback': (code?: string) => {
              if (disposed || seq !== mountSeq) return;
              clearVerifyTimeout();
              token.value = '';
              status.value = 'error';
              loadFailed.value = true;
              errorMessage.value = String(code || 'error');
              options.onError?.(errorMessage.value);
            },
          });
          status.value = 'ready';
          armVerifyTimeout(seq);
        } catch (err: unknown) {
          if (disposed || seq !== mountSeq) return;
          clearVerifyTimeout();
          status.value = 'error';
          loadFailed.value = true;
          errorMessage.value = err instanceof Error ? err.message : 'render_failed';
          options.onError?.(errorMessage.value);
        }
      };

      if (typeof api.ready === 'function') {
        api.ready(renderIntoDom);
      } else {
        renderIntoDom();
      }

      return true;
    } catch (err: unknown) {
      if (disposed || seq !== mountSeq) return false;
      clearVerifyTimeout();
      status.value = 'error';
      loadFailed.value = true;
      errorMessage.value = err instanceof Error ? err.message : 'script_load_failed';
      options.onError?.(errorMessage.value);
      return false;
    }
  };

  const retry = () => mount({ forceReload: true });

  const destroy = () => {
    mountSeq += 1;
    clearVerifyTimeout();
    removeWidget();
    token.value = '';
    status.value = 'idle';
  };

  // 主题/语言变更时仅在已挂载 widget 时自动重渲染
  watch([turnstileTheme, turnstileLanguage], () => {
    if (disposed || !resolveEnabled() || widgetId === null) return;
    void mount();
  });

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true;
      destroy();
    });
  }

  return {
    status,
    token,
    loadFailed,
    errorMessage,
    turnstileTheme,
    turnstileLanguage,
    isWaiting,
    mount,
    reset,
    retry,
    destroy,
  };
}
