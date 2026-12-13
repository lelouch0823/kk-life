/**
 * 最近访问记录管理（支持按账号隔离 + 全局两阶段会话清理）
 * @module composables/useRecentViews
 */
import { ref, computed, type Ref, type ComputedRef } from 'vue';
import { storageGet, storageRemove, storageSet } from '@/utils/storage';
import { registerSessionStore } from '@/utils/session-cleanup';
import { useAuth } from '@/composables/useAuth';

/** 访问记录类型 */
export type RecentViewType = 'order' | 'product' | 'customer';

/** 单条访问记录 */
export interface RecentView {
  type: RecentViewType;
  id: string;
  title: string;
  timestamp: number;
}

const STORAGE_KEY = 'kk-recent-views';
const STORAGE_PREFIX = `${STORAGE_KEY}:`;
const MAX_ITEMS = 10;

// 模块级单例状态（使用 ref 保证响应式）
const recentViewsData: Ref<RecentView[] | null> = ref(null);
let loadedStorageKey = '';

function resolveCurrentStorageKey(): string {
  const userId = String(useAuth().currentUser?.value?.id ?? '').trim();
  return userId ? `${STORAGE_PREFIX}${userId}` : STORAGE_KEY;
}

/**
 * 获取存储的最近访问记录（懒加载，按账号分桶）
 */
function loadViews(): RecentView[] {
  const key = resolveCurrentStorageKey();
  if (recentViewsData.value === null || loadedStorageKey !== key) {
    loadedStorageKey = key;
    const stored = storageGet<RecentView[]>(key, []);
    recentViewsData.value = Array.isArray(stored) ? stored : [];
  }
  return recentViewsData.value;
}

/**
 * 持久化到 localStorage
 */
function saveViews(views: RecentView[]): void {
  const key = resolveCurrentStorageKey();
  loadedStorageKey = key;
  recentViewsData.value = views;
  storageSet(key, views);
}

/**
 * 清空最近访问记录与本地缓存（供登出 / 401 会话清理调用）
 */
export function resetRecentViewsState(): void {
  recentViewsData.value = [];
  if (loadedStorageKey) {
    storageRemove(loadedStorageKey);
  }
  loadedStorageKey = '';
  storageRemove(STORAGE_KEY);
}

registerSessionStore({
  clearMemoryAndTimers: resetRecentViewsState,
  storageKeys: [STORAGE_KEY, { prefix: STORAGE_PREFIX }],
});

/**
 * 最近访问记录 composable
 * 模块级单例，所有组件共享同一份数据
 */
export function useRecentViews(): {
  recentViews: ComputedRef<RecentView[]>;
  addView: (type: RecentViewType, id: string, title: string) => void;
  removeView: (type: RecentViewType, id: string) => void;
  clearRecentViews: () => void;
} {
  /** 按时间排序的访问列表（最新在前，不原地变异响应式数组） */
  const recentViews = computed<RecentView[]>(() => {
    return loadViews().toSorted((a, b) => b.timestamp - a.timestamp);
  });

  /**
   * 添加/更新访问记录
   * 按 type+id 去重，重复时移到最前面
   */
  const addView = (type: RecentViewType, id: string, title: string): void => {
    if (!id || !title) return;

    const views = loadViews();
    const filtered = views.filter((v) => !(v.type === type && v.id === id));
    const next: RecentView[] = [
      { type, id, title, timestamp: Date.now() },
      ...filtered,
    ].slice(0, MAX_ITEMS);
    saveViews(next);
  };

  /**
   * 移除指定记录
   */
  const removeView = (type: RecentViewType, id: string): void => {
    const views = loadViews().filter((v) => !(v.type === type && v.id === id));
    saveViews(views);
  };

  /**
   * 清空所有记录
   */
  const clearRecentViews = (): void => {
    saveViews([]);
  };

  return { recentViews, addView, removeView, clearRecentViews };
}
