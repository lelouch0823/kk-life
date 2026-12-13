/**
 * 全局会话清理注册中心（SessionStorageRegistry）
 *
 * 在退出登录（logout）、跨账号切换或服务端 401 刷新失效时按严格两阶段执行：
 * - Phase 1：同步执行所有已注册 store 的 `clearMemoryAndTimers()`（优先取消挂起防抖定时器、
 *   watcher 与在途控制器，彻底杜绝登出后异步定时把上一账号草稿/聊天记录写回 localStorage）；
 * - Phase 2：统一清理所有声明的持久化 `storageKeys`（支持精确 key 或前缀匹配），再执行传统
 *   `registerSessionCleanup` 回调。
 *
 * 位于 utils 层以避免 composables 之间形成循环依赖。
 */

export type SessionStorageKeySpec = string | { prefix: string };

export interface SessionStoreCleanupSpec {
  /** 同步清理内存状态、防抖/节流定时器与活跃控制器（Phase 1） */
  clearMemoryAndTimers?: () => void;
  /** 需从 localStorage 清除的持久化键名或前缀（Phase 2） */
  storageKeys?: SessionStorageKeySpec[];
}

const cleanupHandlers = new Set<() => void>();
const sessionStores = new Set<SessionStoreCleanupSpec>();

function removeStorageBySpecs(specs: SessionStorageKeySpec[]): void {
  if (typeof localStorage === 'undefined' || specs.length === 0) return;

  const exactKeys = new Set<string>();
  const prefixes: string[] = [];

  for (const spec of specs) {
    if (typeof spec === 'string') {
      if (spec) exactKeys.add(spec);
    } else if (spec && typeof spec.prefix === 'string' && spec.prefix) {
      prefixes.push(spec.prefix);
    }
  }

  try {
    if (prefixes.length > 0) {
      const matchedKeys: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key) continue;
        if (prefixes.some((prefix) => key.startsWith(prefix))) {
          matchedKeys.push(key);
        }
      }
      for (const key of matchedKeys) {
        exactKeys.add(key);
      }
    }

    for (const key of exactKeys) {
      try {
        localStorage.removeItem(key);
      } catch {
        // 隐私模式或存储受限时忽略单条失败
      }
    }
  } catch {
    // 隐私模式或存储不可用时静默忽略
  }
}

/**
 * 注册带两阶段清理语义的会话 Store（供 useFormDraft、useAIChatSession、useScopedStorage 等复用）
 * @returns 取消注册函数
 */
export function registerSessionStore(spec: SessionStoreCleanupSpec): () => void {
  sessionStores.add(spec);
  return () => {
    sessionStores.delete(spec);
  };
}

/**
 * 注册会话清理回调（登出 / 401 时执行，100% 向后兼容）
 * @returns 取消注册函数
 */
export function registerSessionCleanup(handler: () => void): () => void {
  cleanupHandlers.add(handler);
  return () => {
    cleanupHandlers.delete(handler);
  };
}

/**
 * 执行全部已注册的会话清理（严格两阶段，单个失败不影响其余清理）
 */
export function runSessionCleanup(): void {
  // Phase 1：优先同步停止所有挂起防抖定时器、watcher 与内存状态，阻断后续异步回写
  const allStorageSpecs: SessionStorageKeySpec[] = [];
  for (const store of sessionStores) {
    if (Array.isArray(store.storageKeys)) {
      allStorageSpecs.push(...store.storageKeys);
    }
    if (typeof store.clearMemoryAndTimers === 'function') {
      try {
        store.clearMemoryAndTimers();
      } catch (error) {
        console.warn('[SessionCleanup] store memory cleanup failed:', error);
      }
    }
  }

  // Phase 2a：统一清理所有声明的持久化存储键/前缀
  if (allStorageSpecs.length > 0) {
    removeStorageBySpecs(allStorageSpecs);
  }

  // Phase 2b：执行传统清理回调
  for (const handler of cleanupHandlers) {
    try {
      handler();
    } catch (error) {
      console.warn('[SessionCleanup] cleanup handler failed:', error);
    }
  }
}
