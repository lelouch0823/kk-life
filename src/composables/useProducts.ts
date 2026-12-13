import { computed } from 'vue';
import { useResource, type ApiResponse } from './useResource';
import { useToast } from './useToast';
import { useI18n } from './useI18n';
import { useAppRefreshBus } from './useAppRefreshBus';
import { API } from '@/utils/constants';
import { extractErrorMessage } from '@/utils/api-helpers';

// ============================================================
// 类型定义
// ============================================================

/** 产品维度值 */
interface DimensionValue {
  id: string;
  value: string;
  status?: string;
  [key: string]: unknown;
}

/** 产品维度 */
interface Dimension {
  id: string;
  name: string;
  status?: string;
  values?: DimensionValue[];
  [key: string]: unknown;
}

/** 产品变体 */
interface ProductVariant {
  id: string;
  sku: string;
  price?: number;
  costPrice?: number;
  stockQuantity?: number;
  status?: string;
  optionsValues?: string;
  imageId?: string;
  [key: string]: unknown;
}

/** 产品列表项 */
interface ProductListItem {
  id: string;
  name: string;
  spu?: string;
  brand?: string;
  series?: string;
  status?: string;
  price?: number;
  costPrice?: number;
  stockQuantity?: number;
  availableQuantity?: number;
  specifications?: unknown;
  images?: unknown;
  dimensions?: Dimension[];
  [key: string]: unknown;
}

/** 产品详情（含变体和维度） */
interface ProductDetail extends ProductListItem {
  variants?: ProductVariant[];
  [key: string]: unknown;
}

/** 可用筛选器 */
interface ProductFilters {
  brands: string[];
  categories: string[];
}

/** 活跃变体查询结果 */
interface ActiveVariantsResult {
  items: ProductVariant[];
  meta: { total: number; page: number; limit: number };
}

/** 变体图片载荷 */
interface VariantImagePayload {
  imageId: string;
  [key: string]: unknown;
}

/** 维度创建载荷 */
interface DimensionPayload {
  name: string;
  values?: string[];
  [key: string]: unknown;
}

/** 维度归档载荷 */
interface ArchiveDimensionPayload {
  mode?: string;
  [key: string]: unknown;
}

/** 维度影响预览载荷 */
interface DimensionImpactPayload {
  action?: string;
  dimensionId?: string;
  [key: string]: unknown;
}

/** 维度值创建载荷 */
interface DimensionValuePayload {
  value?: string;
  [key: string]: unknown;
}

/** 产品导入项 */
interface ProductImportItem {
  name?: string;
  spu?: string;
  brand?: string;
  [key: string]: unknown;
}

/** 产品导出筛选参数 */
interface ProductExportParams {
  search?: string;
  status?: string;
  brand?: string;
  category?: string;
  hasStock?: string;
  sortBy?: string;
  sortOrder?: string;
  page?: number;
  limit?: number;
}

export function useProducts() {
    const resource = useResource<ProductListItem>(API.MANAGE_PRODUCTS);
    const { addToast } = useToast();
    const { t } = useI18n();
    const { publishDomainRefresh } = useAppRefreshBus();
    const availableFilters = computed<ProductFilters>(() => {
      const lastFilters = resource.lastResponse.value?.filters as ProductFilters | undefined;
      return lastFilters || { brands: [], categories: [] };
    });

    const importProducts = async (items: ProductImportItem[], { importMode = 'replace' }: { importMode?: string } = {}): Promise<ApiResponse> => {
        const res = await resource.rawRequest('/batch', {
            method: 'POST',
            body: JSON.stringify({ items, import_mode: importMode })
        });
        if (res?.success || Number(res?.count || 0) > 0) {
            resource.clearCache();
            publishDomainRefresh('products');
        }
        return res;
    };

    const listProductsForExport = async ({
        search = '',
        status = '',
        brand = '',
        category = '',
        hasStock = '',
        sortBy = '',
        sortOrder = '',
        page = 1,
        limit = 100
    }: ProductExportParams = {}): Promise<ApiResponse> => {
        const params = new URLSearchParams({
            page: String(page || 1),
            limit: String(limit || 100),
            includeFilters: 'false',
        });
        if (search) params.set('search', String(search));
        if (status) params.set('status', String(status));
        if (brand) params.set('brand', String(brand));
        if (category) params.set('category', String(category));
        if (hasStock) params.set('hasStock', String(hasStock));
        if (sortBy) params.set('sortBy', String(sortBy));
        if (sortOrder) params.set('sortOrder', String(sortOrder));
        return resource.rawRequest(`?${params.toString()}`);
    };

    const loadProduct = async (id: string): Promise<ProductDetail> => {
        const res = await resource.rawRequest(`/${id}`);
        if (res.success) {
            return res.data as ProductDetail;
        }
        throw new Error(res?.error || res?.message || 'Load product failed');
    };

    const loadActiveVariants = async ({ search = '', page = 1, limit = 50 }: { search?: string; page?: number; limit?: number } = {}): Promise<ActiveVariantsResult> => {
        const params = new URLSearchParams({
            search: String(search || ''),
            page: String(page || 1),
            limit: String(limit || 50),
        });
        const res = await resource.rawRequest(`/variants?${params.toString()}`);
        if (!res.success) {
            return { items: [], meta: { total: 0, page: 1, limit: Number(limit || 50) } };
        }
        return {
            items: Array.isArray(res.data) ? res.data as ProductVariant[] : [],
            meta: (res.pagination as { total: number; page: number; limit: number }) || { total: 0, page: Number(page || 1), limit: Number(limit || 50) },
        };
    };

    const addVariantImage = async (productId: string, variantId: string, payload: VariantImagePayload): Promise<ApiResponse> => {
        return resource.rawRequest(`/${productId}/variants/${variantId}/images`, {
            method: 'POST',
            body: JSON.stringify(payload),
        });
    };

    const sortVariantImages = async (productId: string, variantId: string, imageIds: string[]): Promise<ApiResponse> => {
        return resource.rawRequest(`/${productId}/variants/${variantId}/images/sort`, {
            method: 'PATCH',
            body: JSON.stringify({ imageIds }),
        });
    };

    const setVariantPrimaryImage = async (productId: string, variantId: string, imageId: string): Promise<ApiResponse> => {
        return resource.rawRequest(`/${productId}/variants/${variantId}/images/${imageId}/primary`, {
            method: 'PATCH',
        });
    };

    const removeVariantImage = async (productId: string, variantId: string, imageId: string): Promise<ApiResponse> => {
        return resource.rawRequest(`/${productId}/variants/${variantId}/images/${imageId}`, {
            method: 'DELETE',
        });
    };

    const createDimension = async (productId: string, payload: DimensionPayload): Promise<ApiResponse> => {
        return resource.rawRequest(`/${productId}/dimensions`, {
            method: 'POST',
            body: JSON.stringify(payload),
        });
    };

    const updateDimension = async (productId: string, dimensionId: string, payload: DimensionPayload): Promise<ApiResponse> => {
        return resource.rawRequest(`/${productId}/dimensions/${dimensionId}`, {
            method: 'PATCH',
            body: JSON.stringify(payload),
        });
    };

    const archiveDimension = async (productId: string, dimensionId: string, payload: ArchiveDimensionPayload = { mode: 'archive_variants' }): Promise<ApiResponse> => {
        return resource.rawRequest(`/${productId}/dimensions/${dimensionId}/archive`, {
            method: 'PATCH',
            body: JSON.stringify(payload),
        });
    };

    const previewDimensionImpact = async (productId: string, payload: DimensionImpactPayload): Promise<ApiResponse> => {
        return resource.rawRequest(`/${productId}/dimensions/impact`, {
            method: 'POST',
            body: JSON.stringify(payload),
        });
    };

    const addDimensionValue = async (productId: string, dimensionId: string, payload: DimensionValuePayload): Promise<ApiResponse> => {
        return resource.rawRequest(`/${productId}/dimensions/${dimensionId}/values`, {
            method: 'POST',
            body: JSON.stringify(payload),
        });
    };

    const archiveDimensionValue = async (productId: string, valueId: string): Promise<ApiResponse> => {
        return resource.rawRequest(`/${productId}/values/${valueId}/archive`, {
            method: 'PATCH',
        });
    };

    const restoreDimensionValue = async (productId: string, valueId: string): Promise<ApiResponse> => {
        return resource.rawRequest(`/${productId}/values/${valueId}/restore`, {
            method: 'PATCH',
        });
    };

    const createProductWithMeta = async (
        payload: Record<string, unknown>,
        options: { idempotencyKey?: string } = {}
    ): Promise<ApiResponse> => {
        const headers: Record<string, string> = {};
        if (options.idempotencyKey) {
            headers['Idempotency-Key'] = options.idempotencyKey;
        }
        const res = await resource.rawRequest('', {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
        });
        if (res?.success) {
            resource.clearCache();
            publishDomainRefresh('products');
        }
        return res;
    };

    const updateProductWithMeta = async (
        productId: string,
        payload: Record<string, unknown>,
        options: { idempotencyKey?: string } = {}
    ): Promise<ApiResponse> => {
        const headers: Record<string, string> = {};
        if (options.idempotencyKey) {
            headers['Idempotency-Key'] = options.idempotencyKey;
        }
        const res = await resource.rawRequest(`/${productId}`, {
            method: 'PATCH',
            headers,
            body: JSON.stringify(payload),
        });
        if (res?.success) {
            resource.clearCache();
            publishDomainRefresh('products');
        }
        return res;
    };

    const updateProductStatus = async (productId: string, status: string): Promise<ApiResponse> => {
        const res = await resource.rawRequest(`/${productId}/status`, {
            method: 'PATCH',
            body: JSON.stringify({ status }),
        });
        if (res?.success) {
            resource.clearCache();
            publishDomainRefresh('products');
        }
        return res;
    };

    const batchUpdateProductStatus = async (productIds: string[], status: 'active' | 'archived'): Promise<ApiResponse> => {
        const res = await resource.rawRequest('/batch/product-status', {
            method: 'POST',
            body: JSON.stringify({ productIds, status }),
        });
        if (res?.success) {
            resource.clearCache();
            publishDomainRefresh('products');
        }
        return res;
    };

    const batchUpdateProductCategory = async (productIds: string[], categoryId: string | null): Promise<ApiResponse> => {
        const res = await resource.rawRequest('/batch/category', {
            method: 'POST',
            body: JSON.stringify({ productIds, categoryId }),
        });
        if (res?.success) {
            resource.clearCache();
            publishDomainRefresh('products');
        }
        return res;
    };

    const createProduct = async (payload: Record<string, unknown>): Promise<ProductListItem | null> => {
        const created = await resource.createItem(payload);
        if (created) publishDomainRefresh('products');
        return created;
    };

    const updateProduct = async (
        id: string | number,
        updates: Record<string, unknown>,
        idKey?: string
    ): Promise<boolean> => {
        const ok = await resource.updateItem(id, updates, idKey);
        if (ok) publishDomainRefresh('products');
        return ok;
    };

    /**
     * 删除商品：当目标商品不在当前分页缓存中（如以图搜图结果）时直接发 DELETE，避免静默返回 false
     */
    const deleteProduct = async (id: string | number, idKey: string = 'id'): Promise<boolean> => {
        const inLocalList = resource.items.value.some((item) => item[idKey] === id);
        if (inLocalList) {
            const ok = await resource.deleteItem(id, idKey);
            if (ok) publishDomainRefresh('products');
            return ok;
        }
        try {
            const res = await resource.rawRequest(`/${id}`, {
                method: 'DELETE',
            });
            if (res?.success) {
                addToast({ message: t('common.deleted'), type: 'success' });
                resource.clearCache();
                publishDomainRefresh('products');
                return true;
            }
            addToast({
                message: res?.error || res?.message || t('common.operationFailed'),
                type: 'error',
            });
            return false;
        } catch (e) {
            addToast({
                message: extractErrorMessage(e, t('common.networkError')),
                type: 'error',
            });
            return false;
        }
    };

    const suggestProducts = async (q: string = '', limit: number = 10): Promise<ApiResponse> => {
        const params = new URLSearchParams({ limit: String(limit) });
        if (q.trim()) params.set('q', q.trim());
        return resource.rawRequest(`/suggest?${params.toString()}`, {
            method: 'GET',
        });
    };

    const getVisualSearchStatus = async (): Promise<ApiResponse> => {
        return resource.rawRequest('/visual-search/status', {
            method: 'GET',
        });
    };

    const searchProductsByImage = async (formData: FormData): Promise<ApiResponse> => {
        return resource.rawRequest('/visual-search', {
            method: 'POST',
            body: formData,
        });
    };

    return {
        products: resource.items,
        loading: resource.loading,
        error: resource.error,
        errorCode: resource.errorCode,
        availableFilters,
        pagination: resource.pagination,
        loadProducts: resource.loadItems,
        clearCache: resource.clearCache,
        createProduct,
        updateProduct,
        deleteProduct,
        importProducts,
        listProductsForExport,
        loadProduct,
        loadActiveVariants,
        addVariantImage,
        sortVariantImages,
        setVariantPrimaryImage,
        removeVariantImage,
        createDimension,
        updateDimension,
        archiveDimension,
        previewDimensionImpact,
        addDimensionValue,
        archiveDimensionValue,
        restoreDimensionValue,
        createProductWithMeta,
        updateProductWithMeta,
        updateProductStatus,
        batchUpdateProductStatus,
        batchUpdateProductCategory,
        suggestProducts,
        getVisualSearchStatus,
        searchProductsByImage,
    };
}
