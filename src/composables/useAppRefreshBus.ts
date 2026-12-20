import { ref, shallowRef, type Ref } from 'vue';

export type RefreshDomain =
  | 'products'
  | 'categories'
  | 'orders'
  | 'purchaseOrders'
  | 'inventory'
  | 'customers'
  | 'stores'
  | 'members'
  | 'stats'
  | 'files'
  | 'spaces'
  | 'outbox'
  | 'audit'
  | 'settings'
  | 'oauth'
  | 'receivables'
  | 'goodsOverview'
  | 'salesOrders'
  | 'all'
  | (string & {});

export interface RefreshEvent {
  module?: string;
  domain?: string;
  timestamp?: number;
  silent?: boolean;
  [key: string]: unknown;
}

export interface NormalizedRefreshEvent {
  module: string;
  domain?: string;
  affectedTopics?: string[];
  timestamp: number;
  silent: boolean;
  [key: string]: unknown;
}

type RefreshListener = (event: NormalizedRefreshEvent) => void;

/**
 * 跨领域刷新依赖失效矩阵（供 Keep-Alive 视图判断失活期脏标与关联联动）
 */
export const DOMAIN_DEPENDENCY_MATRIX: Readonly<Record<string, readonly string[]>> = Object.freeze({
  products: Object.freeze(['products', 'inventory', 'goodsOverview', 'categories', 'stats']),
  categories: Object.freeze(['categories', 'products']),
  orders: Object.freeze(['orders', 'inventory', 'stats', 'customers', 'salesOrders', 'receivables']),
  purchaseOrders: Object.freeze(['purchaseOrders', 'inventory', 'goodsOverview', 'stats']),
  inventory: Object.freeze(['inventory', 'products', 'goodsOverview', 'stats']),
  customers: Object.freeze(['customers', 'orders', 'stats']),
  stores: Object.freeze(['stores', 'inventory', 'members']),
  members: Object.freeze(['members', 'stores']),
  stats: Object.freeze(['stats']),
  files: Object.freeze(['files', 'spaces', 'stats']),
  spaces: Object.freeze(['spaces', 'files']),
  outbox: Object.freeze(['outbox', 'audit']),
  audit: Object.freeze(['audit']),
  settings: Object.freeze(['settings']),
  oauth: Object.freeze(['oauth']),
  receivables: Object.freeze(['receivables', 'orders']),
  goodsOverview: Object.freeze(['goodsOverview', 'products', 'inventory']),
  salesOrders: Object.freeze(['salesOrders', 'orders']),
});

const ALL_KNOWN_TOPICS = Object.freeze(
  Array.from(
    new Set([
      ...Object.keys(DOMAIN_DEPENDENCY_MATRIX),
      ...Object.values(DOMAIN_DEPENDENCY_MATRIX).flat(),
    ])
  )
);

const lastRefreshEvent: Ref<NormalizedRefreshEvent | null> = shallowRef(null);
const listenersByModule = new Map<string, Set<RefreshListener>>();
const topicVersions: Ref<Record<string, number>> = ref({});

function normalizeModuleKey(module?: string): string {
  return String(module || '').trim();
}

function bumpTopics(topics: Iterable<string>): Record<string, number> {
  const uniqueKeys = new Set<string>();
  for (const topic of topics) {
    const key = normalizeModuleKey(topic);
    if (key) uniqueKeys.add(key);
  }
  if (uniqueKeys.size === 0) {
    return topicVersions.value;
  }

  const nextVersions: Record<string, number> = { ...topicVersions.value };
  for (const key of uniqueKeys) {
    nextVersions[key] = (nextVersions[key] || 0) + 1;
  }
  // 单次批量合并写入，消除全局刷新 15+ 次全量响应式对象重建与派发风暴
  topicVersions.value = nextVersions;
  return nextVersions;
}

function bumpTopicVersion(topic: string): number {
  const key = normalizeModuleKey(topic);
  if (!key) return 0;
  const updated = bumpTopics([key]);
  return updated[key] || 0;
}

function invokeListenerSafely(listener: RefreshListener, payload: NormalizedRefreshEvent): void {
  try {
    listener(payload);
  } catch (err) {
    console.error('[useAppRefreshBus] refresh listener failed:', err);
  }
}

function resolveDependentTopics(domain: string): string[] {
  const key = normalizeModuleKey(domain);
  if (!key || key === 'all') {
    const dynamicTopics = Array.from(listenersByModule.keys()).filter(Boolean);
    return Array.from(new Set([...ALL_KNOWN_TOPICS, ...dynamicTopics]));
  }
  const configured = DOMAIN_DEPENDENCY_MATRIX[key];
  if (configured && configured.length > 0) {
    return [...configured];
  }
  return [key];
}

export function useAppRefreshBus() {
  /**
   * 获取指定 topic 的单调递增版本号（默认 0），供 Keep-Alive 视图在 onActivated 中判断失活期是否发生变更
   */
  const getTopicVersion = (topic: string): number => {
    const key = normalizeModuleKey(topic);
    if (!key) return topicVersions.value.__global__ || 0;
    return topicVersions.value[key] || 0;
  };

  /**
   * 发布模块刷新事件（100% 向后兼容；同时递增对应 topic 版本号并以 try/catch 隔离异常监听者）
   */
  const publishRefresh = (event: RefreshEvent = {}): NormalizedRefreshEvent => {
    const module = normalizeModuleKey(event.module);
    const payload: NormalizedRefreshEvent = {
      timestamp: Date.now(),
      silent: true,
      ...event,
      module,
    };

    lastRefreshEvent.value = payload;

    // 空 module 或 'all' = 全局刷新（Header 刷新按钮）：单次批量递增全部主题版本号并通知所有监听者一次
    if (!module || module === 'all') {
      bumpTopics(['__global__', ...resolveDependentTopics('all')]);
      const notified = new Set<RefreshListener>();
      for (const listeners of listenersByModule.values()) {
        for (const listener of listeners) {
          if (notified.has(listener)) continue;
          notified.add(listener);
          invokeListenerSafely(listener, payload);
        }
      }
      return payload;
    }

    bumpTopicVersion(module);
    const listeners = listenersByModule.get(module);
    if (!listeners || listeners.size === 0) return payload;

    for (const listener of listeners) {
      invokeListenerSafely(listener, payload);
    }

    return payload;
  };

  /**
   * 按领域依赖矩阵广播刷新事件：自动递增目标领域及全部下游依赖 topic 版本号并通知关联订阅者（单监听者仅通知一次）
   */
  const publishDomainRefresh = (
    domain: RefreshDomain,
    detail: Record<string, unknown> = {}
  ): NormalizedRefreshEvent => {
    const normalizedDomain = normalizeModuleKey(domain) || 'all';
    const affectedTopics = resolveDependentTopics(normalizedDomain);

    const payload: NormalizedRefreshEvent = {
      timestamp: Date.now(),
      silent: true,
      ...detail,
      domain: normalizedDomain,
      module: normalizedDomain === 'all' ? '' : normalizedDomain,
      affectedTopics,
    };

    lastRefreshEvent.value = payload;

    bumpTopics(
      normalizedDomain === 'all' ? ['__global__', ...affectedTopics] : affectedTopics
    );

    const notified = new Set<RefreshListener>();
    for (const topic of affectedTopics) {
      const listeners = listenersByModule.get(topic);
      if (!listeners) continue;
      for (const listener of listeners) {
        if (notified.has(listener)) continue;
        notified.add(listener);
        invokeListenerSafely(listener, payload);
      }
    }

    // 也通知订阅了全局刷新（module: ''）的监听者
    const globalListeners = listenersByModule.get('');
    if (globalListeners) {
      for (const listener of globalListeners) {
        if (notified.has(listener)) continue;
        notified.add(listener);
        invokeListenerSafely(listener, payload);
      }
    }

    return payload;
  };

  const subscribeModule = (module: string, handler: RefreshListener): (() => void) => {
    // 空 module 合法：订阅全局刷新事件（publishRefresh({ module: '' }) 会通知所有监听者）
    const key = normalizeModuleKey(module);
    if (typeof handler !== 'function') {
      return () => {};
    }

    let listeners = listenersByModule.get(key);
    if (!listeners) {
      listeners = new Set();
      listenersByModule.set(key, listeners);
    }
    listeners.add(handler);

    return () => {
      listeners.delete(handler);
      if (listeners.size === 0) {
        listenersByModule.delete(key);
      }
    };
  };

  return {
    lastRefreshEvent,
    topicVersions,
    getTopicVersion,
    bumpTopics,
    publishRefresh,
    publishDomainRefresh,
    subscribeModule,
    subscribeRefresh: subscribeModule,
  };
}

export function resetAppRefreshBusForTests(): void {
  lastRefreshEvent.value = null;
  listenersByModule.clear();
  topicVersions.value = {};
}
