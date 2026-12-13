/**
 * 多账号隔离持久化存储（Scoped Storage）
 *
 * - 为业务偏好/草稿/搜索历史提供按账号 ID 隔离的持久化键 `${namespace}:${scopeId}`；
 * - 自动注册到 Wave 1A `SessionStorageRegistry`（`registerSessionStore`），
 *   登出 / 401 失活 / 跨账号切换时严格执行两阶段清理（先清内存与定时器，再清存储前缀与兼容旧键）；
 * - 监听同源跨标签页 `storage` 事件，实时同步多窗口状态；
 * - 隐私模式与 QuotaExceededError 全程安全兜底。
 *
 * @module composables/useScopedStorage
 */
import {
  computed,
  getCurrentScope,
  onScopeDispose,
  ref,
  toValue,
  watch,
  type MaybeRefOrGetter,
  type Ref,
} from 'vue';
import { useAuth } from '@/composables/useAuth';
import { registerSessionStore, type SessionStorageKeySpec } from '@/utils/session-cleanup';

export interface ScopedStorageOptions<T> {
  /** 显式账号作用域（如销售顾问 ID）；省略时自动绑定 useAuth().user.id */
  scopeId?: MaybeRefOrGetter<string | null | undefined>;
  /** 兼容迁移历史无作用域键名（如 kk_sales_recent_product_searches） */
  legacyKey?: string;
  /** 读取反序列化与校验函数 */
  deserialize?: (raw: string) => T;
  /** 写入序列化函数 */
  serialize?: (value: T) => string;
  /** 是否监听跨标签页 storage 同步（默认 true） */
  syncAcrossTabs?: boolean;
  /** 是否在会话退出时清理持久化存储（默认 true） */
  clearOnLogout?: boolean;
}

export interface ScopedStorageHandle<T> {
  state: Ref<T>;
  storageKey: Ref<string>;
  scope: Ref<string>;
  read: () => T;
  write: (nextValue: T) => void;
  remove: () => void;
}

function cloneFallback<T>(value: T | (() => T)): T {
  if (typeof value === 'function') {
    return (value as () => T)();
  }
  if (value !== null && typeof value === 'object') {
    try {
      return structuredClone(value);
    } catch {
      return JSON.parse(JSON.stringify(value)) as T;
    }
  }
  return value;
}

function normalizeScopeId(raw: unknown): string {
  const text = String(raw ?? '').trim();
  return text || 'anonymous';
}

function safeGetItem(key: string): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetItem(key: string, value: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, value);
  } catch {
    // 隐私模式或存储配额已满时忽略持久化失败，保留内存态可用
  }
}

function safeRemoveItem(key: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(key);
  } catch {
    // 忽略受限存储环境异常
  }
}

/**
 * 创建与当前登录账号绑定的响应式持久化存储
 */
export function useScopedStorage<T>(
  namespace: string,
  defaultValue: T | (() => T),
  options: ScopedStorageOptions<T> = {}
): ScopedStorageHandle<T> {
  const {
    scopeId,
    legacyKey,
    syncAcrossTabs = true,
    clearOnLogout = true,
    deserialize = (raw: string) => JSON.parse(raw) as T,
    serialize = (val: T) => JSON.stringify(val),
  } = options;

  const auth = useAuth();

  const scope = computed<string>(() => {
    const explicit = scopeId !== undefined ? toValue(scopeId) : undefined;
    if (explicit !== undefined && explicit !== null && String(explicit).trim()) {
      return normalizeScopeId(explicit);
    }
    return normalizeScopeId(auth.currentUser?.value?.id);
  });

  const storageKey = computed<string>(() => `${namespace}:${scope.value}`);

  const readFromStorage = (targetKey: string): T => {
    const raw = safeGetItem(targetKey);
    if (raw !== null) {
      try {
        return deserialize(raw);
      } catch {
        return cloneFallback(defaultValue);
      }
    }

    // 兼容历史无作用域旧键：首次读取时迁移到当前作用域键，并清理旧键避免跨账号串读
    if (legacyKey) {
      const legacyRaw = safeGetItem(legacyKey);
      if (legacyRaw !== null) {
        try {
          const parsed = deserialize(legacyRaw);
          if (scope.value !== 'anonymous') {
            safeSetItem(targetKey, serialize(parsed));
            safeRemoveItem(legacyKey);
          }
          return parsed;
        } catch {
          return cloneFallback(defaultValue);
        }
      }
    }

    return cloneFallback(defaultValue);
  };

  const state = ref<T>(readFromStorage(storageKey.value)) as Ref<T>;

  const read = (): T => {
    const next = readFromStorage(storageKey.value);
    state.value = next;
    return next;
  };

  const write = (nextValue: T): void => {
    state.value = nextValue;
    try {
      safeSetItem(storageKey.value, serialize(nextValue));
    } catch {
      // 序列化异常时保留内存值
    }
  };

  const remove = (): void => {
    safeRemoveItem(storageKey.value);
    if (legacyKey) {
      safeRemoveItem(legacyKey);
    }
    state.value = cloneFallback(defaultValue);
  };

  // 账号作用域变化时切换读取对应分桶（绝不将旧账号内存数据写入新账号键）
  const stopScopeWatch = watch(
    storageKey,
    (nextKey, prevKey) => {
      if (nextKey === prevKey) return;
      state.value = readFromStorage(nextKey);
    },
    { flush: 'sync' }
  );

  // 跨标签页同步
  const handleStorageEvent = (event: StorageEvent): void => {
    if (event.key === null) {
      // 其他标签页触发了 localStorage.clear()
      state.value = cloneFallback(defaultValue);
      return;
    }
    if (event.key !== storageKey.value) return;
    if (event.newValue === null) {
      state.value = cloneFallback(defaultValue);
      return;
    }
    try {
      state.value = deserialize(event.newValue);
    } catch {
      state.value = cloneFallback(defaultValue);
    }
  };

  if (syncAcrossTabs && typeof window !== 'undefined') {
    window.addEventListener('storage', handleStorageEvent);
  }

  // 注册到 Wave 1A 全局会话两阶段清理注册表
  let unregisterSessionStore: (() => void) | null = null;
  if (clearOnLogout) {
    const storageKeys: SessionStorageKeySpec[] = [{ prefix: `${namespace}:` }];
    if (legacyKey) {
      storageKeys.push(legacyKey);
    }
    unregisterSessionStore = registerSessionStore({
      clearMemoryAndTimers: () => {
        state.value = cloneFallback(defaultValue);
      },
      storageKeys,
    });
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      stopScopeWatch();
      if (syncAcrossTabs && typeof window !== 'undefined') {
        window.removeEventListener('storage', handleStorageEvent);
      }
      unregisterSessionStore?.();
      unregisterSessionStore = null;
    });
  }

  return {
    state,
    storageKey,
    scope,
    read,
    write,
    remove,
  };
}
