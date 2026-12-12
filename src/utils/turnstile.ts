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

const prefetchedConfigPromises = new Map<string, Promise<TurnstileConfig | null>>();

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
