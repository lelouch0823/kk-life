import { computed, ref } from 'vue';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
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

function resetState() {
  initialized.value = false;
  loadingSummary.value = false;
  favoriteIds.value = new Set();
  pendingProductIds.value = new Set();
}

export function clearSalesFavoritesState(): void {
  currentScopeId = null;
  summaryRequestSeq += 1;
  scopeEpoch += 1;
  resetState();
}

registerSessionCleanup(clearSalesFavoritesState);

export function useSalesFavorites() {
  const { requestSales } = useRequestAdapters();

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
    loadingSummary.value = true;
    try {
      const response = await requestSales(API.SALES_FAVORITES_SUMMARY, {
        method: 'GET',
        credentials: 'include',
      });
      const result = await response.json().catch(() => null);
      if (seq !== summaryRequestSeq) return false;
      if (response.ok && result?.success && result.data) {
        const ids = Array.isArray(result.data.productIds)
          ? result.data.productIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
          : [];
        favoriteIds.value = new Set(ids);
        initialized.value = true;
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      if (seq === summaryRequestSeq) {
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
      return { ok: false, favorited: false, error: '无效的商品' };
    }
    if (pendingProductIds.value.has(productId)) {
      return { ok: false, favorited: isFavorited(productId) };
    }

    const requestScopeId = currentScopeId;
    const requestEpoch = scopeEpoch;
    const wasFavorited = favoriteIds.value.has(productId);
    const nextIds = new Set(favoriteIds.value);
    if (wasFavorited) nextIds.delete(productId);
    else nextIds.add(productId);
    favoriteIds.value = nextIds;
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
        throw new Error(extractErrorMessage(result, '操作失败'));
      }

      version.value += 1;
      return { ok: true, favorited: !wasFavorited };
    } catch (err) {
      // 仅在仍属同一账号作用域时回滚乐观状态，防止切账号后旧请求回滚污染新账号收藏
      if (requestEpoch === scopeEpoch && currentScopeId === requestScopeId) {
        const rollback = new Set(favoriteIds.value);
        if (wasFavorited) rollback.add(productId);
        else rollback.delete(productId);
        favoriteIds.value = rollback;
      }
      return {
        ok: false,
        favorited: wasFavorited,
        error: err instanceof Error ? err.message : '操作失败',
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
      throw new Error(extractErrorMessage(result, '加载收藏列表失败'));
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
