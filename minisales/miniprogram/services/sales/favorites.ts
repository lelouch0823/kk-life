import { API_ENDPOINTS } from '../../config/api';
import { httpRequest, type PaginationMeta, type RequestCancelController } from '../http/client';
import { normalizeProductCard, type SalesProductCard } from './products';

export interface SalesFavoriteProduct extends SalesProductCard {
  favoriteId: string;
  favoritedAt: number;
}

export async function fetchFavoriteSummary(): Promise<{
  ok: boolean;
  totalCount: number;
  productIds: string[];
}> {
  const res = await httpRequest<{ totalCount?: number; productIds?: string[] }>({
    path: API_ENDPOINTS.salesFavoritesSummary,
    method: 'GET',
  });
  if (!res.ok || !res.data) {
    return { ok: false, totalCount: 0, productIds: [] };
  }
  const ids = Array.isArray(res.data.productIds)
    ? res.data.productIds.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  return {
    ok: true,
    totalCount: Number(res.data.totalCount ?? ids.length),
    productIds: ids,
  };
}

export async function fetchFavoriteList(params: {
  page?: number;
  limit?: number;
  search?: string;
  cancelController?: RequestCancelController;
}): Promise<{
  ok: boolean;
  aborted?: boolean;
  items: SalesFavoriteProduct[];
  pagination: PaginationMeta;
  error: string | null;
}> {
  const res = await httpRequest<Array<Record<string, unknown>>>({
    path: API_ENDPOINTS.salesFavorites,
    method: 'GET',
    cancelController: params.cancelController,
    query: {
      page: params.page ?? 1,
      limit: params.limit ?? 20,
      search: params.search?.trim() || undefined,
    },
  });

  if (!res.ok) {
    return {
      ok: false,
      aborted: res.aborted,
      items: [],
      pagination: { page: params.page ?? 1, limit: params.limit ?? 20, total: 0, totalPages: 1 },
      error: res.aborted ? null : res.error || '收藏列表加载失败',
    };
  }

  const rawItems = Array.isArray(res.data) ? res.data : [];
  const items: SalesFavoriteProduct[] = rawItems.map((item) => {
    const card = normalizeProductCard(item);
    const fav =
      item.favorite && typeof item.favorite === 'object'
        ? (item.favorite as { favoriteId?: string; favoritedAt?: number })
        : {};
    return {
      ...card,
      favoriteId: String(fav.favoriteId || ''),
      favoritedAt: Number(fav.favoritedAt || 0),
    };
  });

  return {
    ok: true,
    items,
    pagination: res.pagination || {
      page: params.page ?? 1,
      limit: params.limit ?? 20,
      total: items.length,
      totalPages: 1,
    },
    error: null,
  };
}

export async function addSalesFavorite(productId: string): Promise<{ ok: boolean; error: string | null }> {
  const res = await httpRequest({
    path: API_ENDPOINTS.salesFavorites,
    method: 'POST',
    data: { productId },
  });
  return { ok: res.ok, error: res.error };
}

export async function removeSalesFavorite(
  productId: string
): Promise<{ ok: boolean; error: string | null }> {
  const res = await httpRequest({
    path: API_ENDPOINTS.salesFavoriteByProduct(productId),
    method: 'DELETE',
  });
  return { ok: res.ok, error: res.error };
}
