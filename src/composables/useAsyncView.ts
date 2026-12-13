/**
 * 统一异步视图控制器与 Keep-Alive 版本化补刷原语
 * @module composables/useAsyncView
 *
 * 消除跨页面手写 requestSeq / AbortController / Keep-Alive 首次双拉守卫样板：
 * - 单调 requestSeq + AbortController 保证乱序响应绝不覆写状态或误清 loading；
 * - 显式状态机（idle / loading / ready / forbidden / error）杜绝把 500 渲染成权限拒绝或把 403 渲染成空列表；
 * - Keep-Alive 激活时基于 useAppRefreshBus topicVersions 仅在失活期间有脏变更（或策略要求）时静默补刷。
 */
import { computed, getCurrentScope, onActivated, onDeactivated, onMounted, onScopeDispose, ref, type Ref } from 'vue';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { isAbortError } from '@/utils/app-error';
import { ErrorCode } from '@/utils/error-codes';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';

export type AsyncViewStatus = 'idle' | 'loading' | 'ready' | 'forbidden' | 'error';

export interface AsyncViewRunOptions {
  silent?: boolean;
  fallbackErrorMessage?: string;
}

export function useAsyncView() {
  const status: Ref<AsyncViewStatus> = ref('idle');
  const loading = ref(false);
  const error = ref('');
  const errorCode: Ref<string | null> = ref(null);

  let requestSeq = 0;
  let activeController: AbortController | null = null;

  const isForbidden = computed(() => errorCode.value === ErrorCode.FORBIDDEN);
  const hasError = computed(() => Boolean(error.value) && errorCode.value !== ErrorCode.FORBIDDEN);

  const abort = (): void => {
    requestSeq += 1;
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    loading.value = false;
  };

  const resetError = (): void => {
    error.value = '';
    errorCode.value = null;
    if (status.value === 'error' || status.value === 'forbidden') {
      status.value = 'idle';
    }
  };

  /**
   * 发起受控异步请求：自动中止前序在途请求，按 (seq, controller) 严格守卫状态写入与 finally。
   */
  const run = async <T>(
    executor: (signal: AbortSignal) => Promise<T>,
    options: AsyncViewRunOptions = {}
  ): Promise<{ ok: true; data: T; aborted: false } | { ok: false; aborted: boolean; error: string; code: string | null }> => {
    const { silent = false, fallbackErrorMessage = '' } = options;

    const seq = ++requestSeq;
    if (activeController) {
      activeController.abort();
    }
    const controller = new AbortController();
    activeController = controller;

    if (!silent) {
      loading.value = true;
      status.value = 'loading';
      error.value = '';
      errorCode.value = null;
    }

    try {
      const data = await executor(controller.signal);
      if (seq !== requestSeq) {
        return { ok: false, aborted: true, error: '', code: null };
      }
      error.value = '';
      errorCode.value = null;
      status.value = 'ready';
      return { ok: true, data, aborted: false };
    } catch (err: unknown) {
      if (seq !== requestSeq || isAbortError(err)) {
        return { ok: false, aborted: true, error: '', code: null };
      }
      const code = classifyError(err);
      const message = extractErrorMessage(err, fallbackErrorMessage);
      errorCode.value = code;
      error.value = message;
      status.value = code === ErrorCode.FORBIDDEN ? 'forbidden' : 'error';
      return { ok: false, aborted: false, error: message, code };
    } finally {
      if (activeController === controller) {
        activeController = null;
      }
      if (seq === requestSeq && !silent) {
        loading.value = false;
      }
    }
  };

  if (getCurrentScope()) {
    onScopeDispose(() => {
      abort();
    });
  }

  return {
    status,
    loading,
    error,
    errorCode,
    isForbidden,
    hasError,
    run,
    abort,
    resetError,
  };
}

export interface KeepAliveRefreshOptions {
  /** 需要关注的 refresh bus topic 列表；失活期间任一 topic 版本递增则在激活时补刷 */
  topics?: string[];
  /** 是否在每次激活时都刷新（例如运维监控页即使无前端写事件也需要拉最新服务端状态） */
  alwaysRefreshOnActivate?: boolean;
  /** 首次挂载回调 */
  onInitialLoad?: () => void | Promise<void>;
  /** 再次激活补刷回调（默认复用 onInitialLoad） */
  onRefresh?: () => void | Promise<void>;
  /** 统一加载回调简写（isInitial=true 为首进，false 为再次激活补刷） */
  load?: (isInitial: boolean) => void | Promise<void>;
  /** 每次激活（含首进）都执行的轻钩子（如绑定全局监听） */
  onActivate?: () => void;
  /** 失活或卸载时清理钩子（如清理防抖定时器与订阅） */
  onDeactivate?: () => void;
}

/**
 * 统一管理 `<keep-alive>` 页面首进防双拉、失活清理与版本化脏标补刷。
 */
export function useKeepAliveRefresh(options: KeepAliveRefreshOptions) {
  const { getTopicVersion } = useAppRefreshBus();
  const topics = options.topics || [];
  const lastSeenVersions = new Map<string, number>();

  let skipFirstActivated = true;
  const isActive = ref(true);

  const snapshotVersions = (): void => {
    for (const topic of topics) {
      lastSeenVersions.set(topic, getTopicVersion(topic));
    }
  };

  const hasDirtyTopic = (): boolean => {
    for (const topic of topics) {
      if (getTopicVersion(topic) !== (lastSeenVersions.get(topic) ?? 0)) {
        return true;
      }
    }
    return false;
  };

  const runInitial = (): void => {
    if (typeof options.onInitialLoad === 'function') {
      void options.onInitialLoad();
    } else if (typeof options.load === 'function') {
      void options.load(true);
    }
  };

  const runRefresh = (): void => {
    if (typeof options.onRefresh === 'function') {
      void options.onRefresh();
    } else if (typeof options.load === 'function') {
      void options.load(false);
    } else if (typeof options.onInitialLoad === 'function') {
      void options.onInitialLoad();
    }
  };

  onMounted(() => {
    isActive.value = true;
    skipFirstActivated = true;
    snapshotVersions();
    options.onActivate?.();
    runInitial();
  });

  onActivated(() => {
    isActive.value = true;
    if (skipFirstActivated) {
      skipFirstActivated = false;
      return;
    }
    options.onActivate?.();
    const dirty = hasDirtyTopic();
    if (options.alwaysRefreshOnActivate || dirty) {
      snapshotVersions();
      runRefresh();
    }
  });

  onDeactivated(() => {
    isActive.value = false;
    snapshotVersions();
    options.onDeactivate?.();
  });

  if (getCurrentScope()) {
    onScopeDispose(() => {
      isActive.value = false;
      options.onDeactivate?.();
    });
  }

  return {
    isActive,
    snapshotVersions,
    hasDirtyTopic,
  };
}
