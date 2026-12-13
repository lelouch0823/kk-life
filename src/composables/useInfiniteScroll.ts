/**
 * SOTA 无限滚动 Composable
 * ========================
 * 使用 IntersectionObserver 实现高性能上拉加载更多：
 * - 修复自动重试与 finally 竞态（重试排队期间保持 isLoading = true，严防并发重复翻页）
 * - 统一管理 debounceTimer 与 retryTimer，在 reset / pause / deactivated / unmount 时彻底清理
 * - 原生适配 Keep-Alive（onActivated / onDeactivated 自动挂起与恢复观察）
 * - 支持大屏首屏未铺满且哨兵仍在视口内时安全续加载（含单周期防循环上限）
 *
 * @module composables/useInfiniteScroll
 */
import {
  ref,
  watch,
  onMounted,
  onActivated,
  onDeactivated,
  onScopeDispose,
  nextTick,
} from 'vue';

export interface UseInfiniteScrollOptions {
  threshold?: number;
  rootMargin?: string;
  debounceMs?: number;
  retryCount?: number;
  retryDelay?: number;
  /** 单次观察触发后若哨兵仍在可视区内且内容未铺满，最多自动续加载次数（默认 3） */
  maxAutoFillSteps?: number;
}

export function useInfiniteScroll(
  loadMoreFn: () => Promise<void>,
  options: UseInfiniteScrollOptions = {}
) {
  const {
    threshold = 0.1,
    rootMargin = '200px',
    debounceMs = 100,
    retryCount = 2,
    retryDelay = 1000,
    maxAutoFillSteps = 3,
  } = options;

  // 核心状态
  const triggerRef = ref<HTMLElement | null>(null);
  const isLoading = ref<boolean>(false);
  const canLoadMore = ref<boolean>(true);
  const isPaused = ref<boolean>(false);
  const error = ref<Error | null>(null);

  // 内部控制状态
  let observer: IntersectionObserver | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let currentRetry = 0;
  let isUnmounted = false;
  let isDeactivated = false;
  let isIntersecting = false;
  let loadGeneration = 0;
  let autoFillSteps = 0;

  const clearTimers = (): void => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const isTriggerStillInViewport = (): boolean => {
    const el = triggerRef.value;
    if (!el || typeof window === 'undefined' || typeof el.getBoundingClientRect !== 'function') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    // 在无布局几何环境（如 jsdom 默认 rect 全为 0）中跳过自动续加载，避免无意义循环
    if (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.bottom === 0) {
      return false;
    }
    const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 0;
    return viewportHeight > 0 && rect.top <= viewportHeight + 120;
  };

  /**
   * 带退避重试与代际守卫的加载函数
   */
  const executeLoadMore = async (isRetryAttempt = false): Promise<void> => {
    if ((!isRetryAttempt && isLoading.value) || !canLoadMore.value || isPaused.value || isUnmounted || isDeactivated) {
      return;
    }

    const gen = loadGeneration;
    isLoading.value = true;
    error.value = null;
    let scheduledRetry = false;

    try {
      await loadMoreFn();
      if (isUnmounted || gen !== loadGeneration) {
        return;
      }
      currentRetry = 0;
    } catch (err: unknown) {
      if (isUnmounted || gen !== loadGeneration) {
        return;
      }
      console.error('[useInfiniteScroll] Load error:', err);
      error.value = err instanceof Error ? err : new Error(String(err));

      // 自动指数退避重试：排队期间维持 isLoading = true，避免并发重复请求
      if (currentRetry < retryCount && !isPaused.value && !isDeactivated) {
        currentRetry += 1;
        scheduledRetry = true;
        console.warn(
          `[useInfiniteScroll] Retrying (${currentRetry}/${retryCount}) in ${retryDelay * currentRetry}ms...`
        );
        retryTimer = setTimeout(() => {
          retryTimer = null;
          if (isUnmounted || isDeactivated || isPaused.value || gen !== loadGeneration) {
            isLoading.value = false;
            return;
          }
          void executeLoadMore(true);
        }, retryDelay * currentRetry);
        return;
      }
    } finally {
      if (!scheduledRetry && !isUnmounted && gen === loadGeneration) {
        isLoading.value = false;
      }
    }

    // 加载成功后若大屏首屏尚未铺满（哨兵仍在可视区内），安全续拉下一页
    if (
      !scheduledRetry &&
      !isUnmounted &&
      !isDeactivated &&
      gen === loadGeneration &&
      canLoadMore.value &&
      !isPaused.value &&
      isIntersecting &&
      autoFillSteps < maxAutoFillSteps
    ) {
      await nextTick();
      if (
        !isUnmounted &&
        !isDeactivated &&
        gen === loadGeneration &&
        canLoadMore.value &&
        !isPaused.value &&
        !isLoading.value &&
        isTriggerStillInViewport()
      ) {
        autoFillSteps += 1;
        debouncedLoadMore();
      }
    }
  };

  /**
   * 防抖执行加载
   */
  const debouncedLoadMore = (): void => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void executeLoadMore(false);
    }, debounceMs);
  };

  /**
   * IntersectionObserver 回调
   */
  const handleIntersection = (entries: IntersectionObserverEntry[]): void => {
    const [entry] = entries;
    isIntersecting = Boolean(entry?.isIntersecting);
    if (isIntersecting && canLoadMore.value && !isPaused.value && !isDeactivated) {
      autoFillSteps = 0;
      debouncedLoadMore();
    }
  };

  const reobserveTrigger = (): void => {
    if (!observer || !triggerRef.value) return;
    observer.unobserve(triggerRef.value);
    observer.observe(triggerRef.value);
  };

  /**
   * 创建 Observer
   */
  const createObserver = (): void => {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (typeof IntersectionObserver === 'undefined') {
      return;
    }

    observer = new IntersectionObserver(handleIntersection, {
      threshold,
      rootMargin,
    });

    if (triggerRef.value && !isDeactivated) {
      observer.observe(triggerRef.value);
    }
  };

  const setCanLoadMore = (value: boolean): void => {
    canLoadMore.value = Boolean(value);
  };

  const pause = (): void => {
    isPaused.value = true;
    clearTimers();
  };

  const resume = (): void => {
    isPaused.value = false;
    if (!isDeactivated && observer && triggerRef.value) {
      reobserveTrigger();
    }
  };

  /**
   * 重置状态（用于下拉刷新/筛选条件变更）
   */
  const reset = (): void => {
    loadGeneration += 1;
    clearTimers();
    canLoadMore.value = true;
    isLoading.value = false;
    isPaused.value = false;
    error.value = null;
    currentRetry = 0;
    autoFillSteps = 0;
    if (!isDeactivated && observer && triggerRef.value) {
      reobserveTrigger();
    }
  };

  const loadMore = (): void => {
    if (!isLoading.value && canLoadMore.value && !isPaused.value && !isDeactivated) {
      autoFillSteps = 0;
      void executeLoadMore(false);
    }
  };

  onMounted(() => {
    isDeactivated = false;
    createObserver();
  });

  onActivated(() => {
    isDeactivated = false;
    if (!observer) {
      createObserver();
    } else if (triggerRef.value) {
      observer.observe(triggerRef.value);
    }
  });

  onDeactivated(() => {
    isDeactivated = true;
    isIntersecting = false;
    clearTimers();
    if (observer && triggerRef.value) {
      observer.unobserve(triggerRef.value);
    }
  });

  watch(triggerRef, (newEl: HTMLElement | null, oldEl: HTMLElement | null) => {
    if (!observer) return;
    if (oldEl) {
      observer.unobserve(oldEl);
    }
    if (newEl && !isDeactivated) {
      observer.observe(newEl);
    }
  });

  onScopeDispose(() => {
    isUnmounted = true;
    loadGeneration += 1;
    clearTimers();
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  });

  return {
    triggerRef,
    isLoading,
    canLoadMore,
    isPaused,
    error,
    setCanLoadMore,
    pause,
    resume,
    reset,
    loadMore,
  };
}
