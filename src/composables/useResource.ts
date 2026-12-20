import { ref, reactive, onScopeDispose, getCurrentScope, toRaw } from 'vue';
import { useAuth } from './useAuth';
import { useToast } from './useToast';
import { useI18n } from './useI18n';
import { ErrorCode, isAuthError } from '@/utils/error-codes';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { isAbortError, isAppError } from '@/utils/app-error';
import { composeAbortSignals } from '@/utils/http-core';
import { registerSessionCleanup } from '@/utils/session-cleanup';
import type { ResourceItem, ApiResponse, PaginationMeta } from '@/utils/api-types';

// Re-export from shared types
export type { ResourceItem, ApiResponse, PaginationMeta } from '@/utils/api-types';

/** 缓存条目结构 */
interface CacheEntry {
    items: unknown[];
    pagination: PaginationMeta;
    timestamp: number;
}

interface ResourceOptions {
    listKey?: string;
    listPath?: string;
    subKey?: string;
    retryCount?: number;
    retryDelay?: number;
    cache?: boolean;
    cacheTTL?: number;
}

/** 带状态信息的错误对象 */
interface ErrorWithStatus extends Error {
    status?: number;
    code?: string;
    data?: { error?: string };
}

// 全局真 LRU 缓存 Map（命中时删除并重新插入移至尾部，超容淘汰头部最久未用项）
const CACHE_MAX_SIZE = 100;
const resourceCache = new Map<string, CacheEntry>();

// 按端点追踪的缓存失效代次：任一实例调用 clearCache()，所有同端点实例下次拉取均带 cache: 'no-store'
const endpointInvalidationGeneration = new Map<string, number>();
// 全局缓存代次：全量清缓存（登出 / 切号）时递增，阻断在途旧读请求回写污染新会话缓存
let globalCacheEpoch = 0;

/**
 * 深拷贝缓存快照（防组件原地 splice/修改属性污染全局缓存；兼容 Vue Proxy 与非克隆值）
 */
function cloneSnapshot<V>(value: V): V {
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    const raw = toRaw(value);
    if (Array.isArray(raw)) {
        return raw.map((entry) => cloneSnapshot(entry)) as unknown as V;
    }
    if (raw instanceof Date) {
        return new Date(raw.getTime()) as unknown as V;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(raw as Record<string, unknown>)) {
        out[key] = cloneSnapshot((raw as Record<string, unknown>)[key]);
    }
    return out as V;
}

function evictOldCacheEntries(): void {
    while (resourceCache.size > CACHE_MAX_SIZE) {
        const oldestKey = resourceCache.keys().next().value;
        if (oldestKey === undefined) break;
        resourceCache.delete(oldestKey);
    }
}

/**
 * 可响应 AbortSignal 中止的等待函数（退避等待期间立即释放，不挂起组件卸载或新请求）
 */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        return Promise.reject(abortErr);
    }
    return new Promise((resolve, reject) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * 清空全局资源缓存（用于登出 / 401 跨账号防串数据）
 */
export function clearAllResourceCache(): void {
    globalCacheEpoch += 1;
    resourceCache.clear();
    endpointInvalidationGeneration.clear();
}

registerSessionCleanup(clearAllResourceCache);

/**
 * SOTA 统一资源管理 Composable
 * 支持：分页、加载状态、细粒度错误处理、AbortController、真 LRU 深拷贝缓存、可中断重试、按 ID 精准乐观回滚
 * @param apiEndpoint - 基础 API 路径
 * @param options - 配置项
 */
export function useResource<T extends ResourceItem = ResourceItem>(apiEndpoint: string, options: ResourceOptions = {}) {
    const {
        listKey = 'data',
        listPath,
        subKey,
        retryCount = 2,
        retryDelay = 1000,
        cache = true,
        cacheTTL = 60000,
    } = options;

    const { authFetch } = useAuth();
    const { addToast } = useToast();
    const { t } = useI18n();

    const items = ref<T[]>([]) as import('vue').Ref<T[]>;
    const loading = ref<boolean>(false);
    const error = ref<string | null>(null);
    const errorCode = ref<string | null>(null);
    const lastResponse = ref<ApiResponse | null>(null);
    const pagination = reactive({
        page: 1,
        limit: 20,
        total: 0,
        totalPages: 1,
    });

    // 列表加载专用 controller 与请求序号：防止旧请求被 abort 后在 finally 覆写新请求的 loading 状态
    let abortController = new AbortController();
    let activeLoadSeq = 0;
    // 记录本实例最近一次直连服务端时看到的端点失效代次
    let observedInvalidationGen = endpointInvalidationGeneration.get(apiEndpoint) || 0;
    // 变更类请求（create/update/delete/rawRequest）专用 controller：
    // 与列表加载彻底隔离，避免列表刷新中止在途变更（UI 回滚但服务端可能已成功）；
    // 仅在组件卸载时中止
    const mutationAbortController = new AbortController();

    // 仅在存在活动 effect scope 时注册清理，避免在普通函数上下文触发 Vue 警告
    if (getCurrentScope()) {
        onScopeDispose(() => {
            abort();
            abortMutations();
        });
    }

    /**
     * 归一化查询参数（显式纳入实际生效的 page 与 limit，避免翻页/改每页数撞同一缓存键）
     */
    const normalizeQueryParams = (
        params: Record<string, string | number | boolean> = {}
    ): Record<string, string | number | boolean> => {
        const merged: Record<string, string | number | boolean | undefined | null> = {
            ...params,
            page: params.page || pagination.page,
            limit: params.limit || pagination.limit,
        };
        const clean: Record<string, string | number | boolean> = {};
        for (const key of Object.keys(merged).sort()) {
            const value = merged[key];
            if (value !== undefined && value !== null && value !== '') {
                clean[key] = value;
            }
        }
        return clean;
    };

    /**
     * 生成缓存键（基于实际生效的归一化参数）
     */
    const getCacheKey = (params: Record<string, string | number | boolean>): string => {
        const normalized = normalizeQueryParams(params);
        return `${apiEndpoint}?${JSON.stringify(normalized)}`;
    };

    /**
     * 提取变更请求失败提示：保留后端 4xx/5xx AppError 业务信息，原生网络异常回退为网络错误提示
     */
    const getMutationErrorMessage = (err: unknown): string => {
        if (isAppError(err)) {
            return extractErrorMessage(err, t('common.networkError'));
        }
        if (
            err &&
            typeof err === 'object' &&
            (('status' in err && Number((err as { status?: unknown }).status) > 0) ||
                ('data' in err && Boolean((err as { data?: unknown }).data)))
        ) {
            return extractErrorMessage(err, t('common.networkError'));
        }
        return t('common.networkError');
    };

    /**
     * 从真 LRU 缓存获取深拷贝快照（命中时刷新热度至尾部，避免返回同一引用被原地篡改）
     */
    const getFromCache = (key: string): CacheEntry | null => {
        if (!cache) return null;
        const cached = resourceCache.get(key);
        if (!cached) return null;

        const now = Date.now();
        if (now - cached.timestamp > cacheTTL) {
            resourceCache.delete(key);
            return null;
        }

        // 真 LRU 刷新：移至 Map 尾部（最近使用）
        resourceCache.delete(key);
        resourceCache.set(key, cached);

        return {
            items: cloneSnapshot(cached.items),
            pagination: { ...cached.pagination },
            timestamp: cached.timestamp,
        };
    };

    /**
     * 写入深拷贝缓存并执行 LRU 淘汰
     */
    const setCache = (key: string, data: CacheEntry): void => {
        if (!cache) return;
        resourceCache.delete(key);
        resourceCache.set(key, {
            items: cloneSnapshot(data.items),
            pagination: { ...data.pagination },
            timestamp: data.timestamp,
        });
        evictOldCacheEntries();
    };

    /**
     * 精确清空当前资源的所有缓存（使用 `${apiEndpoint}?` 避免误伤前缀相似的其他端点）
     */
    const clearCache = (): void => {
        const nextGen = (endpointInvalidationGeneration.get(apiEndpoint) || 0) + 1;
        endpointInvalidationGeneration.set(apiEndpoint, nextGen);
        const exactPrefix = `${apiEndpoint}?`;
        for (const key of resourceCache.keys()) {
            if (key.startsWith(exactPrefix)) {
                resourceCache.delete(key);
            }
        }
    };

    /**
     * 可中断指数退避重试（含 TIMEOUT / 网络异常 / 429 / 5xx）
     */
    const retryWithBackoff = async <R>(
        fn: () => Promise<R>,
        signal: AbortSignal,
        attempt: number = 0
    ): Promise<R> => {
        try {
            return await fn();
        } catch (err: unknown) {
            const errorWithStatus = err as ErrorWithStatus;
            if (isAbortError(errorWithStatus) || signal.aborted) throw err;

            const status = Number(errorWithStatus?.status);
            const isTimeout = errorWithStatus?.code === 'TIMEOUT' || status === 0;
            // 仅重试可恢复错误：网络异常(无 status)、超时(TIMEOUT/0)、429、5xx
            const shouldRetry = !Number.isFinite(status) || isTimeout || status === 429 || status >= 500;
            if (!shouldRetry) throw err;
            if (attempt >= retryCount) throw err;

            const delay = retryDelay * Math.pow(2, attempt);
            console.warn(`Retry attempt ${attempt + 1}/${retryCount} after ${delay}ms`);

            await abortableDelay(delay, signal);
            return retryWithBackoff(fn, signal, attempt + 1);
        }
    };

    /**
     * 辅助函数：根据路径获取对象值
     */
    function getByPath(obj: unknown, path: string): unknown {
        return path.split('.').reduce((p: unknown, c: string) => {
            if (p !== null && p !== undefined && typeof p === 'object') {
                return (p as Record<string, unknown>)?.[c];
            }
            return undefined;
        }, obj);
    }

    /**
     * 加载列表数据 (SOTA 版本)
     * @param params - 查询参数
     * @param forceRefresh - 强制刷新跳过缓存
     */
    const loadItems = async (params: Record<string, string | number | boolean> = {}, forceRefresh: boolean = false): Promise<boolean> => {
        // 取消之前的请求并推进序号
        const requestSeq = ++activeLoadSeq;
        abortController.abort();
        const currentController = new AbortController();
        abortController = currentController;

        loading.value = true;
        error.value = null;
        errorCode.value = null;

        const cleanParams = normalizeQueryParams(params);
        const cacheKey = getCacheKey(cleanParams);

        // 检查缓存
        if (!forceRefresh) {
            const cached = getFromCache(cacheKey);
            if (cached) {
                if (requestSeq !== activeLoadSeq) return false;
                items.value = cached.items as T[];
                Object.assign(pagination, cached.pagination);
                loading.value = false;
                return true;
            }
        }

        try {
            const query = new URLSearchParams(
                Object.entries(cleanParams).map(([k, v]) => [k, String(v)])
            );

            const currentEndpointGen = endpointInvalidationGeneration.get(apiEndpoint) || 0;
            const startGlobalEpoch = globalCacheEpoch;
            const shouldBypassBrowserCache = forceRefresh || currentEndpointGen > observedInvalidationGen;
            observedInvalidationGen = currentEndpointGen;

            const fetchFn = async (): Promise<ApiResponse> => {
                if (requestSeq !== activeLoadSeq || currentController.signal.aborted) {
                    const abortErr = new Error('Request superseded');
                    abortErr.name = 'AbortError';
                    throw abortErr;
                }
                const fetchOptions: RequestInit = {
                    signal: currentController.signal,
                };
                if (shouldBypassBrowserCache) {
                    fetchOptions.cache = 'no-store';
                }
                const res = await authFetch(`${apiEndpoint}?${query.toString()}`, fetchOptions);
                return res.json() as Promise<ApiResponse>;
            };

            const res = await retryWithBackoff(fetchFn, currentController.signal);
            if (requestSeq !== activeLoadSeq) return false;
            lastResponse.value = res;

            if (res.success) {
                const listData = listPath
                    ? getByPath(res, listPath)
                    : (res as Record<string, unknown>)[listKey];

                const finalItems = Array.isArray(listData)
                    ? listData
                    : (subKey && listData && typeof listData === 'object' ? (listData as Record<string, unknown[]>)[subKey] : []) || [];

                items.value = finalItems as T[];

                // 处理分页（统一使用顶层 pagination 字段）
                const meta = res.pagination;
                if (meta) {
                    pagination.page = meta.page || pagination.page;
                    pagination.limit = meta.limit || pagination.limit;
                    pagination.total = meta.total || 0;
                    pagination.totalPages = meta.totalPages || Math.ceil(pagination.total / pagination.limit) || 1;
                }

                // Stale-Write-Back 防护：仅在请求在途期间未发生端点失效或全局清缓存时才回写 LRU
                const latestEndpointGen = endpointInvalidationGeneration.get(apiEndpoint) || 0;
                if (latestEndpointGen === currentEndpointGen && startGlobalEpoch === globalCacheEpoch) {
                    setCache(cacheKey, {
                        items: finalItems,
                        pagination: { ...pagination },
                        timestamp: Date.now(),
                    });
                } else {
                    // 在途期间已有写操作使端点失效，保留下次加载直连服务端的观察基线
                    observedInvalidationGen = Math.min(observedInvalidationGen, currentEndpointGen);
                }

                return true;
            } else {
                error.value = res.error || res.message || t('common.loadFailed');
                addToast({ message: error.value as string, type: 'error' });
                return false;
            }
        } catch (e: unknown) {
            if (requestSeq !== activeLoadSeq) return false;
            if (isAbortError(e)) {
                return false;
            }

            const err = e as ErrorWithStatus;
            const code = classifyError(e);
            errorCode.value = code;

            if (code === ErrorCode.UNAUTHORIZED) {
                error.value = t('common.error.unauthorized');
            } else if (code === ErrorCode.FORBIDDEN) {
                error.value = err?.data?.error || err?.message || t('common.error.forbidden');
            } else if (code === ErrorCode.SERVER_ERROR) {
                error.value = t('common.error.server_error');
            } else {
                error.value = extractErrorMessage(e, t('common.networkError'));
            }

            if (!isAuthError(code)) {
                console.error(`useResource load error [${apiEndpoint}]:`, e);
                addToast({ message: error.value as string, type: 'error' });
            }
            return false;
        } finally {
            if (requestSeq === activeLoadSeq) {
                loading.value = false;
            }
        }
    };

    /**
     * 创建资源
     */
    const createItem = async (data: Record<string, unknown>): Promise<T | null> => {
        try {
            const res = await authFetch(apiEndpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data),
                signal: mutationAbortController.signal,
            }).then(r => r.json() as Promise<ApiResponse>);

            if (res.success) {
                addToast({ message: t('common.created'), type: 'success' });
                clearCache(); // 清空缓存以触发重新加载
                return res.data as T;
            } else {
                addToast({ message: res.error || res.message || t('common.operationFailed'), type: 'error' });
                return null;
            }
        } catch (e: unknown) {
            if (isAbortError(e)) return null;
            addToast({ message: getMutationErrorMessage(e), type: 'error' });
            return null;
        }
    };

    /**
     * 更新资源 (按 idKey 精准乐观更新与回滚，AbortError 同样执行回滚防留脏数据)
     */
    const updateItem = async (id: string | number, updates: Record<string, unknown>, idKey: string = 'id'): Promise<boolean> => {
        const initialIdx = items.value.findIndex(item => item[idKey] === id);

        // 1. 保存深拷贝旧值
        const oldItem = initialIdx !== -1 ? cloneSnapshot(items.value[initialIdx]) : null;

        // 2. 乐观更新
        if (initialIdx !== -1) {
            (items.value as Record<string, unknown>[])[initialIdx] = { ...items.value[initialIdx], ...updates };
        }

        const rollbackById = (): void => {
            if (!oldItem) return;
            const currentIdx = items.value.findIndex(item => item[idKey] === id);
            if (currentIdx !== -1) {
                (items.value as Record<string, unknown>[])[currentIdx] = oldItem;
            }
        };

        try {
            const res = await authFetch(`${apiEndpoint}/${id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(updates),
                signal: mutationAbortController.signal,
            }).then(r => r.json() as Promise<ApiResponse>);

            if (res.success) {
                addToast({ message: t('common.updated'), type: 'success' });
                clearCache(); // 清空缓存
                return true;
            } else {
                rollbackById();
                addToast({ message: res.error || t('common.operationFailed'), type: 'error' });
                return false;
            }
        } catch (e: unknown) {
            rollbackById();
            if (isAbortError(e)) return false;
            addToast({ message: getMutationErrorMessage(e), type: 'error' });
            return false;
        }
    };

    /**
     * 删除资源 (按 idKey 精准乐观删除与回滚，AbortError 同样执行回滚防数据凭空消失)
     */
    const deleteItem = async (id: string | number, idKey: string = 'id'): Promise<boolean> => {
        const idx = items.value.findIndex(item => item[idKey] === id);
        if (idx === -1) return false;

        // 1. 保存深拷贝旧值
        const oldItem = cloneSnapshot(items.value[idx]);

        // 2. 乐观删除
        items.value.splice(idx, 1);
        pagination.total = Math.max(0, pagination.total - 1);

        const rollbackDeletion = (): void => {
            const alreadyPresent = items.value.some(item => item[idKey] === id);
            if (!alreadyPresent) {
                const insertIndex = Math.min(idx, items.value.length);
                items.value.splice(insertIndex, 0, oldItem as T);
                pagination.total += 1;
            }
        };

        try {
            const res = await authFetch(`${apiEndpoint}/${id}`, {
                method: 'DELETE',
                signal: mutationAbortController.signal,
            }).then(r => r.json() as Promise<ApiResponse>);

            if (res.success) {
                addToast({ message: t('common.deleted'), type: 'success' });
                clearCache();
                return true;
            } else {
                rollbackDeletion();
                addToast({ message: res.error || t('common.operationFailed'), type: 'error' });
                return false;
            }
        } catch (e: unknown) {
            rollbackDeletion();
            if (isAbortError(e)) return false;
            addToast({ message: getMutationErrorMessage(e), type: 'error' });
            return false;
        }
    };

    /**
     * 取消正在进行的列表加载请求
     */
    const abort = (): void => {
        activeLoadSeq += 1;
        abortController.abort();
    };

    /**
     * 取消正在进行的变更类请求（仅在组件卸载时调用）
     */
    const abortMutations = (): void => {
        mutationAbortController.abort();
    };

    /**
     * 原始请求 (带 Auth 和 BaseURL)
     */
    const rawRequest = async (subPath: string, options: RequestInit = {}): Promise<ApiResponse> => {
        const url = subPath ? `${apiEndpoint}${subPath}` : apiEndpoint;
        const headers = new Headers(options.headers);
        if (!headers.has('Content-Type') && !(options.body instanceof FormData)) {
            headers.set('Content-Type', 'application/json');
        }
        // 合成调用方 AbortSignal 与卸载 mutationAbortController.signal，绝不静默吞掉调用方中止信号
        const composed = composeAbortSignals([options.signal, mutationAbortController.signal]);
        try {
            const res = await authFetch(url, {
                ...options,
                headers,
                ...(composed.signal ? { signal: composed.signal } : {}),
            });
            return (await res.json()) as ApiResponse;
        } finally {
            composed.cleanup();
        }
    };

    return {
        items,
        loading,
        error,
        errorCode,
        lastResponse,
        pagination,
        loadItems,
        createItem,
        updateItem,
        deleteItem,
        clearCache,
        abort,
        rawRequest,
    };
}
