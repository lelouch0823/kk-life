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

let prefetchedConfigPromise: Promise<TurnstileConfig | null> | null = null;

async function fetchTurnstileConfig(): Promise<TurnstileConfig | null> {
  const response = await request(API.TURNSTILE_VERIFY);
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
export function prefetchTurnstileConfig(): Promise<TurnstileConfig | null> {
  if (!prefetchedConfigPromise) {
    const pending = fetchTurnstileConfig().catch(() => {
      if (prefetchedConfigPromise === pending) {
        prefetchedConfigPromise = null;
      }
      return null;
    });
    prefetchedConfigPromise = pending;
  }
  return prefetchedConfigPromise;
}

/**
 * 消费已预取的 Turnstile 配置；若无在途预取则直接发起一次请求
 */
export function consumeTurnstileConfig(): Promise<TurnstileConfig | null> {
  if (prefetchedConfigPromise) {
    const pending = prefetchedConfigPromise;
    prefetchedConfigPromise = null;
    return pending;
  }
  return fetchTurnstileConfig();
}

export function resetTurnstileConfigPrefetch(): void {
  prefetchedConfigPromise = null;
}
