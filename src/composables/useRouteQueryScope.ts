/**
 * Keep-Alive 视图并发安全路由查询作用域原语 (useKeepAliveRouteQuery)
 * @module composables/useRouteQueryScope
 *
 * 根治 `<keep-alive>` 保活页面中手写裸 `watch(() => route.query.*)` 导致的 3 类跨页污染：
 * 1. 失活视图响应其他路由的 `?id=` / `?edit=` / `?q=`，弹出僵尸弹窗并发起越界 404 请求；
 * 2. 离开页面时失活 watcher 误清筛选态或全局搜索词，触发后台静默重拉；
 * 3. 弹窗关闭 watcher 在路由切换或失活期间跨路由误删目标页的 query 参数。
 *
 * 核心不变量：
 * - 双重锁：`isViewActive`（`onActivated`/`onDeactivated`）&& `route.path === targetPath`；
 * - 失活期间既不消费外部 `route.query` 变更，也不覆写或清空任何 URL query；
 * - 再次激活切回本路由时，仅当关注参数相对上次已消费值发生真实变化才按需同步。
 */
import {
  computed,
  getCurrentInstance,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  watch,
  type ComputedRef,
  type Ref,
  type WatchSource,
  type WatchStopHandle,
} from 'vue';
import {
  useRoute,
  useRouter,
  type LocationQuery,
  type LocationQueryRaw,
  type RouteLocationNormalizedLoaded,
  type RouteLocationRaw,
} from 'vue-router';

export function normalizeRoutePath(path: unknown): string {
  const raw = typeof path === 'string' ? path.trim() : '';
  if (!raw) return '';
  if (raw === '/') return '/';
  return raw.replace(/\/+$/, '');
}

export function normalizeQueryValue(raw: unknown): string {
  if (Array.isArray(raw)) {
    const first = raw.find((item) => typeof item === 'string');
    return typeof first === 'string' ? first : '';
  }
  return typeof raw === 'string' ? raw : '';
}

export interface RouteQueryRouterLike {
  replace: (to: RouteLocationRaw) => unknown;
}

export interface UseKeepAliveRouteQueryOptions {
  /** 本视图归属的规范路由路径（如 `/admin/orders`）；默认捕获初始化时的 `route.path` */
  routePath?: string;
  /** 可选自定义路由对象（便于测试或外部传入） */
  route?: Pick<RouteLocationNormalizedLoaded, 'path' | 'query'>;
  /** 可选自定义路由器对象 */
  router?: RouteQueryRouterLike;
  /** 可选额外激活态判定谓词 */
  isActive?: () => boolean;
}

export interface WatchQueryParamOptions {
  /** 是否在初始化时（且处于活跃态）立即消费当前值；默认 false */
  immediate?: boolean;
  /** 为 true 时空值不触发 handler（适用于 `?id=` / `?edit=` 深链弹窗触发）；默认 false */
  ignoreEmpty?: boolean;
  /** Keep-Alive 再次激活切回本路由时，若参数已变化是否自动同步；默认 true */
  syncOnActivate?: boolean;
  /** 可选附加响应源（例如列表数据就绪后再尝试匹配 `?id=`） */
  extraSources?: WatchSource<unknown>[];
}

export interface SyncQueryRefOptions {
  /** 初始化时是否从 URL 水合 ref；默认 true */
  immediate?: boolean;
  /** 可选合法性校验（如 `?tab=` 白名单校验） */
  validate?: (value: string) => boolean;
  /** 是否将 ref 变更回写 URL；默认 true */
  writeToUrl?: boolean;
  /** 值为空串时是否删除 query key；默认 true */
  clearWhenEmpty?: boolean;
}

export interface KeepAliveRouteQueryScope {
  isViewActive: Ref<boolean>;
  isRouteMatch: ComputedRef<boolean>;
  isScopeActive: ComputedRef<boolean>;
  getQueryValue: (key: string) => string;
  clearQueryParam: (keys: string | string[]) => boolean;
  setQueryParam: (key: string, value: string | null | undefined) => boolean;
  watchQueryParam: (
    key: string,
    handler: (value: string, prevValue: string | undefined) => void | Promise<void>,
    options?: WatchQueryParamOptions
  ) => WatchStopHandle;
  bindModalQueryCleanup: (
    isOpenSource: WatchSource<boolean>,
    keys: string | string[]
  ) => WatchStopHandle;
  syncQueryRef: (
    key: string,
    targetRef: Ref<string>,
    options?: SyncQueryRefOptions
  ) => () => void;
}

function buildReplaceTarget(
  route: Pick<RouteLocationNormalizedLoaded, 'path' | 'query'> | undefined,
  nextQuery: LocationQueryRaw
): RouteLocationRaw {
  const path = typeof route?.path === 'string' && route.path ? route.path : '';
  return path ? { path, query: nextQuery } : { query: nextQuery };
}

export function useKeepAliveRouteQuery(
  options: UseKeepAliveRouteQueryOptions = {}
): KeepAliveRouteQueryScope {
  const route = options.route ?? useRoute();
  const router = options.router ?? useRouter();
  const targetPath = normalizeRoutePath(options.routePath ?? route?.path);

  const isViewActive = ref<boolean>(true);

  if (getCurrentInstance()) {
    onMounted(() => {
      isViewActive.value = true;
    });
    onActivated(() => {
      isViewActive.value = true;
    });
    onDeactivated(() => {
      isViewActive.value = false;
    });
    onBeforeUnmount(() => {
      isViewActive.value = false;
    });
  }

  const isRouteMatch = computed<boolean>(() => {
    const currentPath = normalizeRoutePath(route?.path);
    // 真实 Vue Router 运行时 route.path 恒为非空字符串，严格要求与 targetPath 精确相等；
    // 仅在孤立组件单元测试桩省略 route.path 时退回仅由 isViewActive 守卫。
    if (!targetPath || !currentPath) {
      return true;
    }
    return currentPath === targetPath;
  });

  const isScopeActive = computed<boolean>(() => {
    if (!isViewActive.value || !isRouteMatch.value) return false;
    if (typeof options.isActive === 'function' && !options.isActive()) return false;
    return true;
  });

  const getQueryValue = (key: string): string => {
    const query = route?.query;
    if (!query || typeof query !== 'object') return '';
    return normalizeQueryValue(query[key]);
  };

  const clearQueryParam = (keys: string | string[]): boolean => {
    if (!isScopeActive.value) return false;
    const query = route?.query;
    if (!query || typeof query !== 'object' || typeof router?.replace !== 'function') {
      return false;
    }

    const keyList = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
    if (keyList.length === 0) return false;

    let changed = false;
    const nextQuery: Record<string, LocationQuery[string]> = { ...query };
    for (const key of keyList) {
      if (Object.prototype.hasOwnProperty.call(nextQuery, key) && nextQuery[key] !== undefined) {
        delete nextQuery[key];
        changed = true;
      }
    }
    if (!changed) return false;

    Promise.resolve(router.replace(buildReplaceTarget(route, nextQuery))).catch(() => {});
    return true;
  };

  const setQueryParam = (key: string, value: string | null | undefined): boolean => {
    if (!isScopeActive.value || !key || typeof router?.replace !== 'function') return false;
    const query = route?.query && typeof route.query === 'object' ? route.query : {};
    const normalized = value === null || value === undefined ? '' : String(value);

    if (!normalized) {
      return clearQueryParam(key);
    }

    const current = normalizeQueryValue(query[key]);
    if (current === normalized) return false;

    const nextQuery: Record<string, LocationQuery[string]> = {
      ...query,
      [key]: normalized,
    };
    Promise.resolve(router.replace(buildReplaceTarget(route, nextQuery))).catch(() => {});
    return true;
  };

  const watchQueryParam = (
    key: string,
    handler: (value: string, prevValue: string | undefined) => void | Promise<void>,
    watchOptions: WatchQueryParamOptions = {}
  ): WatchStopHandle => {
    const {
      immediate = false,
      ignoreEmpty = false,
      syncOnActivate = true,
      extraSources = [],
    } = watchOptions;

    let hasInitialized = false;
    let lastDeliveredValue: string | undefined = isScopeActive.value
      ? getQueryValue(key)
      : undefined;

    const sources: WatchSource<unknown>[] = [
      isScopeActive,
      () => getQueryValue(key),
      ...extraSources,
    ];

    return watch(
      sources,
      (newValues, oldValues) => {
        const activeNow = Boolean(newValues[0]);
        const currentValue = String(newValues[1] ?? '');

        const wasActive = Array.isArray(oldValues) ? Boolean(oldValues[0]) : false;
        const isInitialCall = !hasInitialized;
        hasInitialized = true;

        if (!activeNow) {
          return;
        }

        // 首次 immediate 触发：仅当显式声明 immediate: true 时执行
        if (isInitialCall) {
          lastDeliveredValue = currentValue;
          if (!immediate) return;
          if (ignoreEmpty && !currentValue) return;
          void handler(currentValue, undefined);
          return;
        }

        // 检查额外源是否发生变化
        let extraChanged = false;
        if (extraSources.length > 0 && Array.isArray(oldValues)) {
          for (let i = 0; i < extraSources.length; i += 1) {
            if (newValues[2 + i] !== oldValues[2 + i]) {
              extraChanged = true;
              break;
            }
          }
        }

        // 从失活切回活跃时：若禁止激活补同步且无额外源变化，则仅刷新基线不触发
        if (!wasActive && !syncOnActivate && !extraChanged) {
          lastDeliveredValue = currentValue;
          return;
        }

        const valueChanged = currentValue !== lastDeliveredValue;
        if (!valueChanged && !extraChanged) {
          return;
        }

        const prevValue = lastDeliveredValue;
        lastDeliveredValue = currentValue;

        if (ignoreEmpty && !currentValue) {
          return;
        }

        void handler(currentValue, prevValue);
      },
      { immediate: true }
    );
  };

  const bindModalQueryCleanup = (
    isOpenSource: WatchSource<boolean>,
    keys: string | string[]
  ): WatchStopHandle => {
    return watch(isOpenSource, (isOpen) => {
      if (!isOpen && isScopeActive.value) {
        clearQueryParam(keys);
      }
    });
  };

  const syncQueryRef = (
    key: string,
    targetRef: Ref<string>,
    syncOptions: SyncQueryRefOptions = {}
  ): (() => void) => {
    const {
      immediate = true,
      validate,
      writeToUrl = true,
      clearWhenEmpty = true,
    } = syncOptions;

    const isValid = (val: string): boolean => (typeof validate === 'function' ? validate(val) : true);

    const stopUrlToRef = watchQueryParam(
      key,
      (nextVal) => {
        if (!isValid(nextVal)) return;
        if (targetRef.value !== nextVal) {
          targetRef.value = nextVal;
        }
      },
      { immediate, ignoreEmpty: false, syncOnActivate: true }
    );

    const stopRefToUrl = writeToUrl
      ? watch(targetRef, (nextVal) => {
          if (!isScopeActive.value) return;
          const normalized = typeof nextVal === 'string' ? nextVal : '';
          if (!normalized && clearWhenEmpty) {
            clearQueryParam(key);
            return;
          }
          if (!isValid(normalized)) return;
          setQueryParam(key, normalized);
        })
      : () => {};

    return () => {
      stopUrlToRef();
      stopRefToUrl();
    };
  };

  return {
    isViewActive,
    isRouteMatch,
    isScopeActive,
    getQueryValue,
    clearQueryParam,
    setQueryParam,
    watchQueryParam,
    bindModalQueryCleanup,
    syncQueryRef,
  };
}
