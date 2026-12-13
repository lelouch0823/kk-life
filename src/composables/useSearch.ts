import { ref, watch, effectScope, getCurrentScope, onScopeDispose, type EffectScope } from 'vue';
import { useAuth } from '@/composables/useAuth';
import { useI18n } from '@/composables/useI18n';
import { extractErrorMessage } from '@/utils/api-helpers';
import { registerSessionCleanup } from '@/utils/session-cleanup';

interface SearchResponse {
    success: boolean;
    data?: unknown[];
}

// 模块级共享 ref - FileManagerToolbar（输入端）和 FileManager/index.vue（消费端）共享同一 searchQuery
const searchQuery = ref<string>('');
const searchResults = ref<unknown[]>([]);
const isSearching = ref<boolean>(false);
const searchError = ref<string | null>(null);

let sharedSearchTimeout: ReturnType<typeof setTimeout> | null = null;
let searchRequestSeq = 0;
let searchAbortController: AbortController | null = null;
let watcherRefCount = 0;
let sharedWatcherScope: EffectScope | null = null;
let activeAuthFetch: ((url: string, options?: RequestInit) => Promise<Response>) | null = null;
let activeTranslate: ((key: string, fallback?: string) => string) | null = null;

function cancelPendingSearch(): void {
    searchRequestSeq += 1;
    if (sharedSearchTimeout) {
        clearTimeout(sharedSearchTimeout);
        sharedSearchTimeout = null;
    }
    if (searchAbortController) {
        searchAbortController.abort();
        searchAbortController = null;
    }
    isSearching.value = false;
}

export function resetSearchState(): void {
    cancelPendingSearch();
    searchQuery.value = '';
    searchResults.value = [];
    searchError.value = null;
}

registerSessionCleanup(resetSearchState);

const performSearch = async (
    query: string,
    authFetch: (url: string, options?: RequestInit) => Promise<Response>,
    t: (key: string, fallback?: string) => string
): Promise<void> => {
    if (!query) {
        cancelPendingSearch();
        searchResults.value = [];
        searchError.value = null;
        return;
    }

    const requestSeq = ++searchRequestSeq;
    if (searchAbortController) {
        searchAbortController.abort();
    }
    const controller = new AbortController();
    searchAbortController = controller;
    isSearching.value = true;
    searchError.value = null;
    try {
        const res = await authFetch(`/api/manage/search?q=${encodeURIComponent(query)}`, {
            signal: controller.signal,
        });
        const data: SearchResponse = await res.json() as SearchResponse;
        if (requestSeq !== searchRequestSeq) return;
        if (data.success) {
            searchResults.value = data.data ?? [];
        } else {
            searchResults.value = [];
        }
    } catch (err: unknown) {
        if (requestSeq !== searchRequestSeq) return;
        if (err instanceof Error && err.name === 'AbortError') return;
        console.error('Search failed', err);
        searchError.value = extractErrorMessage(err, t('search.failed', '搜索失败'));
        searchResults.value = [];
    } finally {
        if (searchAbortController === controller) {
            searchAbortController = null;
        }
        if (requestSeq === searchRequestSeq) {
            isSearching.value = false;
        }
    }
};

export function useSearch() {
    const { authFetch } = useAuth();
    const { t } = useI18n();
    activeAuthFetch = authFetch;
    activeTranslate = t;

    // 使用 detached effectScope 按引用计数管理唯一共享 watcher，
    // 防止首个调用组件卸载后静默销毁 watch 导致后续组件搜索失效
    if (!sharedWatcherScope) {
        sharedWatcherScope = effectScope(true);
        sharedWatcherScope.run(() => {
            watch(searchQuery, (newVal: string) => {
                if (sharedSearchTimeout) {
                    clearTimeout(sharedSearchTimeout);
                    sharedSearchTimeout = null;
                }
                if (!newVal) {
                    cancelPendingSearch();
                    searchResults.value = [];
                    searchError.value = null;
                    return;
                }
                sharedSearchTimeout = setTimeout(() => {
                    sharedSearchTimeout = null;
                    if (activeAuthFetch && activeTranslate) {
                        void performSearch(newVal, activeAuthFetch, activeTranslate);
                    }
                }, 400);
            });
        });
    }

    if (getCurrentScope()) {
        watcherRefCount += 1;
        onScopeDispose(() => {
            watcherRefCount = Math.max(0, watcherRefCount - 1);
            if (watcherRefCount === 0) {
                cancelPendingSearch();
                sharedWatcherScope?.stop();
                sharedWatcherScope = null;
                activeAuthFetch = null;
                activeTranslate = null;
            }
        });
    }

    return {
        searchQuery,
        searchResults,
        isSearching,
        searchError,
        performSearch: (query: string) => performSearch(query, authFetch, t),
    };
}
