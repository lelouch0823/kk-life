/**
 * 最近输入历史管理（支持按账号隔离 + 全局会话两阶段清理）
 * @module composables/useRecentInputs
 */
import { ref, type Ref } from 'vue';
import { storageGet, storageSet, storageRemove, addToHistoryList } from '@/utils/storage';
import { registerSessionStore } from '@/utils/session-cleanup';
import { useAuth } from '@/composables/useAuth';

const STORAGE_PREFIX = 'kk-recent-inputs-';
const MAX_HISTORY_PER_FIELD = 5;

interface RecentInputsData {
  [field: string]: string[];
}

const activeCaches = new Set<Ref<RecentInputsData | null>>();

registerSessionStore({
  clearMemoryAndTimers: () => {
    for (const cacheRef of activeCaches) {
      cacheRef.value = null;
    }
  },
  storageKeys: [{ prefix: STORAGE_PREFIX }],
});

/**
 * 最近输入历史 composable
 * @param namespace - 命名空间
 */
export function useRecentInputs(namespace = 'order') {
  const auth = useAuth();
  const cache: Ref<RecentInputsData | null> = ref(null);
  let cachedStorageKey = '';
  activeCaches.add(cache);

  const resolveStorageKey = (): string => {
    const userId = String(auth.currentUser?.value?.id ?? '').trim();
    return userId ? `${STORAGE_PREFIX}${namespace}:${userId}` : `${STORAGE_PREFIX}${namespace}`;
  };

  const loadFromStorage = (): RecentInputsData => {
    const key = resolveStorageKey();
    if (cache.value && cachedStorageKey === key) return cache.value;
    cachedStorageKey = key;
    const loaded = storageGet<RecentInputsData>(key, {});
    cache.value = loaded && typeof loaded === 'object' ? loaded : {};
    return cache.value;
  };

  const saveToStorage = (data: RecentInputsData): void => {
    const key = resolveStorageKey();
    cachedStorageKey = key;
    storageSet(key, data);
    cache.value = data;
  };

  const getRecent = (field: string): string[] => {
    const data = loadFromStorage();
    return data[field] || [];
  };

  const saveRecent = (field: string, value: string): void => {
    const data = loadFromStorage();
    const next: RecentInputsData = {
      ...data,
      [field]: addToHistoryList(data[field] || [], value, MAX_HISTORY_PER_FIELD),
    };
    saveToStorage(next);
  };

  const saveMultiple = (fields: Record<string, string>): void => {
    if (!fields || typeof fields !== 'object') return;
    const data = loadFromStorage();
    const next: RecentInputsData = { ...data };
    for (const [field, value] of Object.entries(fields)) {
      if (value) {
        next[field] = addToHistoryList(next[field] || [], value, MAX_HISTORY_PER_FIELD);
      }
    }
    saveToStorage(next);
  };

  const clearAll = (): void => {
    const key = resolveStorageKey();
    storageRemove(key);
    storageRemove(`${STORAGE_PREFIX}${namespace}`);
    cachedStorageKey = key;
    cache.value = {};
  };

  const clearField = (field: string): void => {
    const data = loadFromStorage();
    const next: RecentInputsData = { ...data };
    delete next[field];
    saveToStorage(next);
  };

  return { getRecent, saveRecent, saveMultiple, clearAll, clearField };
}
