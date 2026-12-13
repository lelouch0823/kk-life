import { API } from '@/utils/constants';
import { request } from '@/utils/http-core';

export interface TurnstileConfig {
  enabled: boolean;
  siteKey: string | null;
  isAdmin?: boolean;
}

interface TurnstileConfigApiResponse {
  success?: boolean;
  data?: {
    enabled?: boolean;
    siteKey?: string | null;
    isAdmin?: boolean;
  };
}

export interface TurnstileConfigOptions {
  scope?: 'login';
}

export interface TurnstileApi {
  render: (container: HTMLElement, options: Record<string, unknown>) => string | number;
  reset: (widgetId?: string | number) => void;
  remove: (widgetId: string | number) => void;
  ready?: (callback: () => void) => void;
}

export const TURNSTILE_SCRIPT_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

const TURNSTILE_SCRIPT_SELECTOR = 'script[src*="challenges.cloudflare.com/turnstile/v0/api.js"]';
const DEFAULT_SCRIPT_TIMEOUT_MS = 12000;

const prefetchedConfigPromises = new Map<string, Promise<TurnstileConfig | null>>();
let scriptLoadPromise: Promise<TurnstileApi> | null = null;

function getWindowTurnstile(): TurnstileApi | null {
  if (typeof window === 'undefined') return null;
  const api = (window as unknown as { turnstile?: TurnstileApi }).turnstile;
  return api && typeof api.render === 'function' ? api : null;
}

function removeFailedTurnstileScripts(): void {
  if (typeof document === 'undefined') return;
  const scripts = document.querySelectorAll<HTMLScriptElement>(TURNSTILE_SCRIPT_SELECTOR);
  scripts.forEach((el) => {
    if (el.dataset.turnstileState === 'error' || !getWindowTurnstile()) {
      el.parentNode?.removeChild(el);
    }
  });
}

/**
 * 仅在后端明确开启 Turnstile 时按需注入脚本，避免关闭态或弱网下阻塞首屏连接。
 * 若既有脚本已标记失败，会先移除坏节点再重新注入，确保手动重试真正可恢复。
 */
export function ensureTurnstileScriptLoaded(options: { forceReload?: boolean } = {}): HTMLScriptElement | null {
  if (typeof document === 'undefined') return null;

  const existing = document.querySelector<HTMLScriptElement>(TURNSTILE_SCRIPT_SELECTOR);
  if (existing) {
    if (options.forceReload || existing.dataset.turnstileState === 'error') {
      existing.parentNode?.removeChild(existing);
    } else {
      return existing;
    }
  }

  const script = document.createElement('script');
  script.src = TURNSTILE_SCRIPT_SRC;
  script.async = true;
  script.defer = true;
  script.dataset.turnstileState = 'loading';
  script.addEventListener(
    'load',
    () => {
      script.dataset.turnstileState = 'loaded';
    },
    { once: true }
  );
  script.addEventListener(
    'error',
    () => {
      script.dataset.turnstileState = 'error';
    },
    { once: true }
  );
  document.head.appendChild(script);
  return script;
}

/**
 * Promise 化等待 Turnstile 脚本与全局对象就绪；
 * 加载失败或超时会自动移除坏 `<script>` 标签并清除缓存 Promise，使下次重试重新拉取脚本。
 */
export function loadTurnstileScript(
  options: { timeoutMs?: number; forceReload?: boolean } = {}
): Promise<TurnstileApi> {
  const existingApi = getWindowTurnstile();
  if (existingApi) {
    return Promise.resolve(existingApi);
  }

  if (options.forceReload) {
    scriptLoadPromise = null;
    removeFailedTurnstileScripts();
  }

  if (scriptLoadPromise) {
    return scriptLoadPromise;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;

  scriptLoadPromise = new Promise<TurnstileApi>((resolve, reject) => {
    if (typeof document === 'undefined') {
      scriptLoadPromise = null;
      reject(new Error('Turnstile requires a browser document'));
      return;
    }

    const script = ensureTurnstileScriptLoaded({ forceReload: options.forceReload });
    if (!script) {
      scriptLoadPromise = null;
      reject(new Error('Failed to inject Turnstile script'));
      return;
    }

    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      script.removeEventListener('load', onLoad);
      script.removeEventListener('error', onError);
    };

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      script.dataset.turnstileState = 'error';
      if (script.parentNode) {
        script.parentNode.removeChild(script);
      }
      scriptLoadPromise = null;
      reject(new Error(message));
    };

    const succeed = (api: TurnstileApi) => {
      if (settled) return;
      settled = true;
      cleanup();
      scriptLoadPromise = null;
      resolve(api);
    };

    const checkReady = () => {
      const api = getWindowTurnstile();
      if (api) {
        succeed(api);
        return true;
      }
      return false;
    };

    const onLoad = () => {
      checkReady();
    };

    const onError = () => {
      fail('Turnstile script failed to load');
    };

    script.addEventListener('load', onLoad);
    script.addEventListener('error', onError);

    if (checkReady()) return;

    pollTimer = setInterval(() => {
      checkReady();
    }, 50);

    timeoutTimer = setTimeout(() => {
      if (!checkReady()) {
        fail('Turnstile script load timeout');
      }
    }, timeoutMs);
  });

  return scriptLoadPromise;
}

export function resetTurnstileScriptLoader(): void {
  scriptLoadPromise = null;
}

function getScopeKey(options?: TurnstileConfigOptions): string {
  return options?.scope === 'login' ? 'login' : 'default';
}

function buildTurnstileConfigUrl(options?: TurnstileConfigOptions): string {
  return options?.scope === 'login' ? `${API.TURNSTILE_VERIFY}?scope=login` : API.TURNSTILE_VERIFY;
}

async function fetchTurnstileConfig(
  options?: TurnstileConfigOptions
): Promise<TurnstileConfig | null> {
  const response = await request(buildTurnstileConfigUrl(options));
  const payload = (await response.json()) as TurnstileConfigApiResponse;
  if (!payload?.success || !payload.data) {
    return null;
  }
  return {
    enabled: Boolean(payload.data.enabled),
    siteKey: payload.data.siteKey ?? null,
    isAdmin: Boolean(payload.data.isAdmin),
  };
}

/**
 * 提前并发预取 Turnstile 配置（与登录页 chunk 加载并行，消除串行等待）
 */
export function prefetchTurnstileConfig(
  options?: TurnstileConfigOptions
): Promise<TurnstileConfig | null> {
  const key = getScopeKey(options);
  let existing = prefetchedConfigPromises.get(key);
  if (!existing) {
    const pending = fetchTurnstileConfig(options).catch(() => {
      if (prefetchedConfigPromises.get(key) === pending) {
        prefetchedConfigPromises.delete(key);
      }
      return null;
    });
    prefetchedConfigPromises.set(key, pending);
    existing = pending;
  }
  return existing;
}

/**
 * 消费已预取的 Turnstile 配置；若无在途预取则直接发起一次请求
 */
export function consumeTurnstileConfig(
  options?: TurnstileConfigOptions
): Promise<TurnstileConfig | null> {
  const key = getScopeKey(options);
  const pending = prefetchedConfigPromises.get(key);
  if (pending) {
    prefetchedConfigPromises.delete(key);
    return pending;
  }
  return fetchTurnstileConfig(options);
}

export function resetTurnstileConfigPrefetch(): void {
  prefetchedConfigPromises.clear();
}
