import { computed, ref } from 'vue';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { useI18n } from '@/composables/useI18n';
import { API } from '@/utils/constants';
import { extractErrorMessage } from '@/utils/api-helpers';
import { registerSessionCleanup } from '@/utils/session-cleanup';
import type { SalesProduct } from '@/composables/useSalesProducts';

export interface SalesFavoriteProduct extends SalesProduct {
  favorite?: {
    favoriteId: string;
    favoritedAt: number;
  } | null;
}

export interface SalesFavoriteListResult {
  items: SalesFavoriteProduct[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

// 模块级单例状态（按 salespersonId 作用域隔离，与 useSalesPreorderBag / useNotifications 一致）
const initialized = ref(false);
const loadingSummary = ref(false);
const favoriteIds = ref<Set<string>>(new Set());
const pendingProductIds = ref<Set<string>>(new Set());
const version = ref(0);

let currentScopeId: string | null = null;
let summaryRequestSeq = 0;
let scopeEpoch = 0;
/** 单调变更纪元 + 局部最新意图映射，防止迟到的 refreshSummary 覆盖期间发生的乐观 toggleFavorite */
let mutationEpoch = 0;
const recentMutations = new Map<string, { favorited: boolean; epoch: number }>();

function resetState() {
  initialized.value = false;
  loadingSummary.value = false;
  favoriteIds.value = new Set();
  pendingProductIds.value = new Set();
  recentMutations.clear();
}

export function clearSalesFavoritesState(): void {
  currentScopeId = null;
  summaryRequestSeq += 1;
  scopeEpoch += 1;
  mutationEpoch += 1;
  resetState();
}

registerSessionCleanup(clearSalesFavoritesState);

export function useSalesFavorites() {
  const { requestSales } = useRequestAdapters();
  const { t } = useI18n();

  const totalCount = computed(() => favoriteIds.value.size);

  const isFavorited = (productId?: string | null): boolean => {
    const id = String(productId || '').trim();
    return Boolean(id && favoriteIds.value.has(id));
  };

  const isProductPending = (productId?: string | null): boolean => {
    const id = String(productId || '').trim();
    return Boolean(id && pendingProductIds.value.has(id));
  };

  const refreshSummary = async (): Promise<boolean> => {
    if (!currentScopeId) return false;
    const seq = ++summaryRequestSeq;
    const startScopeEpoch = scopeEpoch;
    const startMutationEpoch = mutationEpoch;
    loadingSummary.value = true;
    try {
      const response = await requestSales(API.SALES_FAVORITES_SUMMARY, {
        method: 'GET',
        credentials: 'include',
      });
      const result = await response.json().catch(() => null);
      if (seq !== summaryRequestSeq || startScopeEpoch !== scopeEpoch) return false;
      if (response.ok && result?.success && result.data) {
        const ids = Array.isArray(result.data.productIds)
          ? result.data.productIds.filter(
              (id: unknown): id is string => typeof id === 'string' && id.length > 0
            )
          : [];
        const merged = new Set<string>(ids);
        // 若在本次 summary 在途期间用户执行过乐观收藏/取消收藏，保留更新纪元的本地状态不被旧快照覆写
        if (mutationEpoch !== startMutationEpoch) {
          for (const [pid, record] of recentMutations.entries()) {
            if (record.epoch > startMutationEpoch) {
              if (record.favorited) merged.add(pid);
              else merged.delete(pid);
            }
          }
        }
        favoriteIds.value = merged;
        initialized.value = true;
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      if (seq === summaryRequestSeq && startScopeEpoch === scopeEpoch) {
        loadingSummary.value = false;
      }
    }
  };

  const setSalespersonScope = (salespersonId: string | null | undefined) => {
    const clean = String(salespersonId || '').trim() || null;
    if (!clean) {
      clearSalesFavoritesState();
      return;
    }
    if (clean === currentScopeId && initialized.value) {
      return;
    }
    currentScopeId = clean;
    summaryRequestSeq += 1;
    scopeEpoch += 1;
    mutationEpoch += 1;
    resetState();
    void refreshSummary();
  };

  const setPending = (productId: string, active: boolean) => {
    const next = new Set(pendingProductIds.value);
    if (active) next.add(productId);
    else next.delete(productId);
    pendingProductIds.value = next;
  };

  /**
   * 乐观切换商品收藏状态（点击心形一键收藏/取消收藏），失败自动回滚
   */
  const toggleFavorite = async (
    product: Pick<SalesProduct, 'id'> & Partial<SalesProduct>
  ): Promise<{ ok: boolean; favorited: boolean; error?: string }> => {
    const productId = String(product?.id || '').trim();
    if (!productId) {
      return {
        ok: false,
        favorited: false,
        error: t('sales.favorites.invalidProduct', '无效的商品'),
      };
    }
    if (pendingProductIds.value.has(productId)) {
      return { ok: false, favorited: isFavorited(productId) };
    }

    const requestScopeId = currentScopeId;
    const requestEpoch = scopeEpoch;
    const opEpoch = ++mutationEpoch;
    const wasFavorited = favoriteIds.value.has(productId);
    const targetFavorited = !wasFavorited;

    const nextIds = new Set(favoriteIds.value);
    if (targetFavorited) nextIds.add(productId);
    else nextIds.delete(productId);
    favoriteIds.value = nextIds;
    recentMutations.set(productId, { favorited: targetFavorited, epoch: opEpoch });
    setPending(productId, true);

    try {
      const response = wasFavorited
        ? await requestSales(API.SALES_FAVORITE_BY_PRODUCT(productId), {
            method: 'DELETE',
            credentials: 'include',
          })
        : await requestSales(API.SALES_FAVORITES, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ productId }),
          });

      const result = await response.json().catch(() => null);
      if (requestEpoch !== scopeEpoch || currentScopeId !== requestScopeId) {
        return { ok: false, favorited: isFavorited(productId) };
      }
      if (!response.ok || !result?.success) {
        throw new Error(
          extractErrorMessage(result, t('sales.favorites.toggleFailed', '收藏操作失败，请重试'))
        );
      }

      version.value += 1;
      return { ok: true, favorited: targetFavorited };
    } catch (err) {
      // 仅在仍属同一账号作用域时回滚乐观状态，防止切账号后旧请求回滚污染新账号收藏
      if (requestEpoch === scopeEpoch && currentScopeId === requestScopeId) {
        const rollback = new Set(favoriteIds.value);
        if (wasFavorited) rollback.add(productId);
        else rollback.delete(productId);
        favoriteIds.value = rollback;
        recentMutations.set(productId, { favorited: wasFavorited, epoch: ++mutationEpoch });
      }
      return {
        ok: false,
        favorited: wasFavorited,
        error:
          err instanceof Error
            ? err.message
            : t('sales.favorites.toggleFailed', '收藏操作失败，请重试'),
      };
    } finally {
      if (requestEpoch === scopeEpoch && currentScopeId === requestScopeId) {
        setPending(productId, false);
      }
    }
  };

  const fetchFavoriteProducts = async ({
    search = '',
    page = 1,
    limit = 20,
    signal,
  }: {
    search?: string;
    page?: number;
    limit?: number;
    signal?: AbortSignal;
  } = {}): Promise<SalesFavoriteListResult> => {
    const params = new URLSearchParams();
    params.set('page', String(page));
    params.set('limit', String(limit));
    if (search.trim()) {
      params.set('search', search.trim());
    }

    const response = await requestSales(`${API.SALES_FAVORITES}?${params.toString()}`, {
      method: 'GET',
      credentials: 'include',
      ...(signal ? { signal } : {}),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.success) {
      throw new Error(
        extractErrorMessage(result, t('sales.favorites.loadFailed', '加载收藏列表失败'))
      );
    }

    return {
      items: Array.isArray(result.data) ? (result.data as SalesFavoriteProduct[]) : [],
      pagination: {
        page: Number(result.pagination?.page || page),
        limit: Number(result.pagination?.limit || limit),
        total: Number(result.pagination?.total || 0),
        totalPages: Number(result.pagination?.totalPages || 0),
      },
    };
  };

  return {
    initialized,
    loadingSummary,
    totalCount,
    version,
    setSalespersonScope,
    refreshSummary,
    isFavorited,
    isProductPending,
    toggleFavorite,
    fetchFavoriteProducts,
  };
}
