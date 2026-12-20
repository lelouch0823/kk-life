/**
 * useCommandPalette - 全局命令面板状态管理（SOTA 单一有序真源版）
 *
 * 根治修复：
 * - 单一 `groupedResults` + `flatOrderedItems` 驱动渲染与键盘选中，彻底消除分组重排与回车执行错位；
 * - 移除与 admin-features 重复的 `action-settings`；
 * - 实体搜索结果导航保留 `item.id` / 文件搜索词，支持直达详情弹窗；
 * - `moveUp`/`moveDown` 空列表安全守卫，分类 badge 统一走 i18n。
 */
import {
  ref,
  computed,
  watch,
  effectScope,
  getCurrentScope,
  onScopeDispose,
  type EffectScope,
} from 'vue';
import { useRouter } from 'vue-router';
import { useAuth } from '@/composables/useAuth';
import { useAccessControl } from '@/composables/useAccessControl';
import { useI18n } from '@/composables/useI18n';
import { isAbortError } from '@/utils/app-error';
import { registerSessionCleanup } from '@/utils/session-cleanup';
import {
  getAdminFeatureByEntityType,
  getAdminFeaturePath,
  getCommandAdminFeatures,
} from '@/config/admin-features';

// ---------- 类型定义 ----------

export type PaletteCategory =
  | 'navigation'
  | 'actions'
  | 'files'
  | 'products'
  | 'orders'
  | 'customers';

export interface CommandItem {
  id: string;
  label: string;
  subtitle?: string;
  icon: string;
  category: PaletteCategory;
  action: () => void | Promise<unknown>;
  permission?: string;
  keywords?: string[];
}

export interface SearchResult {
  id: string;
  entityId?: string;
  title: string;
  subtitle?: string;
  type: 'file' | 'product' | 'order' | 'customer';
  icon: string;
  action: () => void;
}

export interface PaletteRenderEntry {
  id: string;
  kind: 'command' | 'search';
  category: PaletteCategory;
  title: string;
  subtitle?: string;
  icon: string;
  badgeKey: string | null;
  flatIndex: number;
  action: () => void | Promise<unknown>;
}

export interface PaletteGroup {
  category: PaletteCategory;
  items: PaletteRenderEntry[];
}

const REMOTE_SEARCH_PERMISSIONS = [
  'files:read',
  'products:read',
  'orders:read',
  'orders:manage',
] as const;

const CATEGORY_ORDER: readonly PaletteCategory[] = [
  'navigation',
  'actions',
  'files',
  'products',
  'orders',
  'customers',
];

// ---------- 全局单例状态 ----------

const isOpen = ref(false);
const query = ref('');
const selectedIndex = ref(0);
const searchResults = ref<SearchResult[]>([]);
const isSearching = ref(false);

let searchTimeout: ReturnType<typeof setTimeout> | null = null;
let remoteSearchSeq = 0;
let remoteSearchController: AbortController | null = null;
let watcherRefCount = 0;
let sharedWatcherScope: EffectScope | null = null;
let activeSearchRunner: ((q: string) => Promise<void>) | null = null;

function cancelPendingRemoteSearch(): void {
  remoteSearchSeq += 1;
  if (searchTimeout) {
    clearTimeout(searchTimeout);
    searchTimeout = null;
  }
  if (remoteSearchController) {
    remoteSearchController.abort();
    remoteSearchController = null;
  }
  isSearching.value = false;
}

export function resetCommandPaletteState(): void {
  cancelPendingRemoteSearch();
  isOpen.value = false;
  query.value = '';
  selectedIndex.value = 0;
  searchResults.value = [];
}

registerSessionCleanup(resetCommandPaletteState);

function getCategoryFromEntityType(type: string): PaletteCategory {
  if (type === 'file') return 'files';
  if (type === 'product') return 'products';
  if (type === 'order') return 'orders';
  if (type === 'customer') return 'customers';
  return 'actions';
}

// ---------- Composable ----------

export function useCommandPalette() {
  const router = useRouter();
  const { authFetch } = useAuth();
  const { hasPermission, permissionsLoaded } = useAccessControl();
  const { t } = useI18n();

  const open = () => {
    isOpen.value = true;
    query.value = '';
    selectedIndex.value = 0;
    searchResults.value = [];
  };

  const close = () => {
    cancelPendingRemoteSearch();
    isOpen.value = false;
    query.value = '';
    selectedIndex.value = 0;
    searchResults.value = [];
  };

  const toggle = () => {
    if (isOpen.value) {
      close();
    } else {
      open();
    }
  };

  // ---------- 内置命令注册（严格由 admin-features.ts 单一真源派生，不重复硬编码 settings） ----------

  const builtinCommands = computed<CommandItem[]>(() => [
    ...getCommandAdminFeatures().map((feature) => ({
      id: `nav-${feature.key}`,
      label: t(feature.commandLabelKey || feature.labelKey),
      icon: feature.icon,
      category: 'navigation' as const,
      action: () => router.push(getAdminFeaturePath(feature.key)),
      permission: feature.permission,
      keywords: feature.commandKeywords || [],
    })),
  ]);

  const availableCommands = computed<CommandItem[]>(() => {
    if (!permissionsLoaded.value) return [];
    return builtinCommands.value.filter((cmd) => {
      if (!cmd.permission) return true;
      return hasPermission(cmd.permission);
    });
  });

  // ---------- 本地命令过滤 ----------

  const filteredCommands = computed<CommandItem[]>(() => {
    const q = query.value.trim().toLowerCase();
    if (!q) return availableCommands.value;

    return availableCommands.value.filter((cmd) => {
      const haystack = [cmd.label, cmd.subtitle || '', ...(cmd.keywords || [])]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  });

  // ---------- 远程搜索 ----------

  const canPerformRemoteSearch = computed<boolean>(() => {
    if (!permissionsLoaded.value) return false;
    return REMOTE_SEARCH_PERMISSIONS.some((permission) => hasPermission(permission));
  });

  const performRemoteSearch = async (q: string) => {
    if (!q || q.length < 2 || !canPerformRemoteSearch.value) {
      cancelPendingRemoteSearch();
      searchResults.value = [];
      return;
    }

    const requestSeq = ++remoteSearchSeq;
    if (remoteSearchController) {
      remoteSearchController.abort();
    }
    const controller = new AbortController();
    remoteSearchController = controller;
    isSearching.value = true;
    try {
      const res = await authFetch(`/api/manage/search?q=${encodeURIComponent(q)}&scope=all`, {
        signal: controller.signal,
      });
      const data = await res.json();
      if (requestSeq !== remoteSearchSeq) return;
      if (data.success && Array.isArray(data.data)) {
        searchResults.value = data.data.map((item: Record<string, unknown>) => {
          const type = String(item.result_type || '') as SearchResult['type'];
          const entityId = item.id != null ? String(item.id) : '';
          return {
            id: `${type}-${entityId}`,
            entityId,
            title: getTitle(item, type),
            subtitle: getSubtitle(item, type),
            type,
            icon: getIcon(type),
            action: () => navigateToEntity(item, type, router),
          };
        });
      }
    } catch (err) {
      if (requestSeq !== remoteSearchSeq || isAbortError(err)) return;
      searchResults.value = [];
    } finally {
      if (remoteSearchController === controller) {
        remoteSearchController = null;
      }
      if (requestSeq === remoteSearchSeq) {
        isSearching.value = false;
      }
    }
  };

  activeSearchRunner = performRemoteSearch;
  if (!sharedWatcherScope) {
    sharedWatcherScope = effectScope(true);
    sharedWatcherScope.run(() => {
      watch(query, (newVal) => {
        selectedIndex.value = 0;
        if (searchTimeout) {
          clearTimeout(searchTimeout);
          searchTimeout = null;
        }
        const trimmed = newVal ? newVal.trim() : '';
        if (trimmed.length < 2 || !canPerformRemoteSearch.value) {
          cancelPendingRemoteSearch();
          searchResults.value = [];
          return;
        }
        searchTimeout = setTimeout(() => {
          searchTimeout = null;
          void activeSearchRunner?.(trimmed);
        }, 300);
      });
    });
  }

  if (getCurrentScope()) {
    watcherRefCount += 1;
    onScopeDispose(() => {
      watcherRefCount = Math.max(0, watcherRefCount - 1);
      if (watcherRefCount === 0) {
        cancelPendingRemoteSearch();
        sharedWatcherScope?.stop();
        sharedWatcherScope = null;
        activeSearchRunner = null;
      }
    });
  }

  // ---------- 单一有序分组与平铺真源（UI 渲染与键盘执行 100% 共享同一索引顺序） ----------

  const orderedProjection = computed<{ groups: PaletteGroup[]; flat: PaletteRenderEntry[] }>(() => {
    const buckets = new Map<PaletteCategory, Omit<PaletteRenderEntry, 'flatIndex'>[]>();

    const pushToBucket = (
      category: PaletteCategory,
      entry: Omit<PaletteRenderEntry, 'flatIndex'>
    ) => {
      let list = buckets.get(category);
      if (!list) {
        list = [];
        buckets.set(category, list);
      }
      list.push(entry);
    };

    for (const cmd of filteredCommands.value) {
      pushToBucket(cmd.category, {
        id: cmd.id,
        kind: 'command',
        category: cmd.category,
        title: cmd.label,
        subtitle: cmd.subtitle,
        icon: cmd.icon,
        badgeKey: null,
        action: cmd.action,
      });
    }

    if (query.value.trim()) {
      for (const result of searchResults.value) {
        const category = getCategoryFromEntityType(result.type);
        pushToBucket(category, {
          id: result.id,
          kind: 'search',
          category,
          title: result.title,
          subtitle: result.subtitle,
          icon: result.icon,
          badgeKey: `commandPalette.categories.${category}`,
          action: result.action,
        });
      }
    }

    const groups: PaletteGroup[] = [];
    const flat: PaletteRenderEntry[] = [];
    for (const category of CATEGORY_ORDER) {
      const bucketItems = buckets.get(category);
      if (!bucketItems || bucketItems.length === 0) continue;
      const indexedItems: PaletteRenderEntry[] = bucketItems.map((entry) => {
        const indexed: PaletteRenderEntry = { ...entry, flatIndex: flat.length };
        flat.push(indexed);
        return indexed;
      });
      groups.push({ category, items: indexedItems });
    }

    return { groups, flat };
  });

  const groupedResults = computed<PaletteGroup[]>(() => orderedProjection.value.groups);
  const flatOrderedItems = computed<PaletteRenderEntry[]>(() => orderedProjection.value.flat);

  // 保持兼容导出 allResults
  const allResults = computed(() =>
    flatOrderedItems.value.map((entry) => ({
      type: entry.kind,
      data: entry,
    }))
  );

  const totalResults = computed(() => flatOrderedItems.value.length);

  // 当搜索结果变更导致 selectedIndex 越界时自动钳制
  watch(totalResults, (len) => {
    if (len === 0) {
      selectedIndex.value = 0;
    } else if (selectedIndex.value >= len) {
      selectedIndex.value = len - 1;
    }
  });

  // ---------- 键盘导航（空列表安全守卫，绝不出现 -1） ----------

  const moveUp = () => {
    const len = totalResults.value;
    if (len <= 0) {
      selectedIndex.value = 0;
      return;
    }
    selectedIndex.value = selectedIndex.value > 0 ? selectedIndex.value - 1 : len - 1;
  };

  const moveDown = () => {
    const len = totalResults.value;
    if (len <= 0) {
      selectedIndex.value = 0;
      return;
    }
    selectedIndex.value = selectedIndex.value < len - 1 ? selectedIndex.value + 1 : 0;
  };

  const executeItem = (entry: PaletteRenderEntry | undefined) => {
    if (!entry) return;
    entry.action();
    close();
  };

  const executeSelected = () => {
    executeItem(flatOrderedItems.value[selectedIndex.value]);
  };

  return {
    isOpen,
    query,
    selectedIndex,
    isSearching,
    searchResults,
    filteredCommands,
    groupedResults,
    flatOrderedItems,
    allResults,
    totalResults,

    open,
    close,
    toggle,
    moveUp,
    moveDown,
    executeItem,
    executeSelected,
  };
}

// ---------- 辅助函数 ----------

function getTitle(item: Record<string, unknown>, type: string): string {
  const { t } = useI18n();
  if (type === 'file') return (item.name as string) || t('commandPalette.fallbacks.unnamedFile');
  if (type === 'product') return (item.name as string) || t('commandPalette.fallbacks.unnamedProduct');
  if (type === 'order') return (item.order_no as string) || t('commandPalette.fallbacks.unknownOrder');
  if (type === 'customer') return (item.name as string) || t('commandPalette.fallbacks.unknownCustomer');
  return t('commandPalette.fallbacks.unknown');
}

function getSubtitle(item: Record<string, unknown>, type: string): string {
  if (type === 'file') return (item.path as string) || '';
  if (type === 'product') return (item.sku as string) || '';
  if (type === 'order') return (item.customer_name as string) || '';
  if (type === 'customer') return (item.phone as string) || '';
  return '';
}

function getIcon(type: string): string {
  if (type === 'file') return 'photo';
  const feature = getAdminFeatureByEntityType(type);
  if (feature) return feature.icon;
  return 'document';
}

function navigateToEntity(
  item: Record<string, unknown>,
  type: string,
  router: ReturnType<typeof useRouter>
) {
  if (type === 'file') {
    const query: Record<string, string> = {};
    if (typeof item.name === 'string' && item.name.trim()) {
      query.q = item.name.trim();
    } else if (item.id != null) {
      query.fileId = String(item.id);
    }
    router.push({ path: getAdminFeaturePath('files'), query });
    return;
  }

  const feature = getAdminFeatureByEntityType(type);
  if (feature) {
    const query: Record<string, string> = {};
    if (item.id != null && String(item.id).trim()) {
      query.id = String(item.id);
    }
    router.push({ path: getAdminFeaturePath(feature.key), query });
  }
}
