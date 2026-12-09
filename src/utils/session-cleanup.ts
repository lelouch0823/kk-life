/**
 * 全局会话清理注册中心
 *
 * 在退出登录（logout）或服务端返回 401 时统一触发，清空权限缓存、
 * 资源内存缓存、通知轮询、打印模板缓存、在途上传队列以及本地草稿与最近访问。
 * 位于 utils 层以避免 composables 之间形成循环依赖。
 */

const cleanupHandlers = new Set<() => void>();

/**
 * 注册会话清理回调（登出 / 401 时执行）
 * @returns 取消注册函数
 */
export function registerSessionCleanup(handler: () => void): () => void {
  cleanupHandlers.add(handler);
  return () => {
    cleanupHandlers.delete(handler);
  };
}

/**
 * 执行全部已注册的会话清理回调（单个失败不影响其余清理）
 */
export function runSessionCleanup(): void {
  for (const handler of cleanupHandlers) {
    try {
      handler();
    } catch (error) {
      console.warn('[SessionCleanup] cleanup handler failed:', error);
    }
  }
}
