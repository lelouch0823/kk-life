/**
 * 门店管理 API Composable（/api/manage/stores）
 * @module composables/useStores
 */
import { ref, type Ref } from 'vue';
import { API } from '@/utils/constants';
import { useAuth } from './useAuth';
import { useToast } from './useToast';
import { useI18n } from './useI18n';
import { useAppRefreshBus } from './useAppRefreshBus';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';

export interface StoreItem {
  id: string;
  code: string;
  name: string;
  region?: string | null;
  address?: string | null;
  phone?: string | null;
  isActive: boolean;
  hasLocalInventory: boolean;
  allowCrossStoreInventoryView: boolean | null;
  shareInventoryToPeers: boolean;
  sortOrder: number;
  memberCount?: number;
  salesCount?: number;
  orderCount?: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface StorePayload {
  code?: string;
  name?: string;
  region?: string | null;
  address?: string | null;
  phone?: string | null;
  isActive?: boolean;
  hasLocalInventory?: boolean;
  allowCrossStoreInventoryView?: boolean | null;
  shareInventoryToPeers?: boolean;
  sortOrder?: number;
}

export function useStores() {
  const { authFetchJson } = useAuth();
  const { addToast } = useToast();
  const { t } = useI18n();
  const { publishDomainRefresh } = useAppRefreshBus();

  const stores: Ref<StoreItem[]> = ref([]);
  const loading = ref(false);
  const error = ref('');
  const errorCode: Ref<string | null> = ref(null);
  const pagination = ref({
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
  });
  let loadReqId = 0;

  const loadStores = async (params: {
    page?: number;
    limit?: number;
    search?: string;
    includeInactive?: boolean;
  } = {}): Promise<StoreItem[]> => {
    const reqId = ++loadReqId;
    loading.value = true;
    error.value = '';
    errorCode.value = null;
    try {
      const query = new URLSearchParams();
      if (params.page) query.set('page', String(params.page));
      if (params.limit) query.set('limit', String(params.limit));
      if (params.search) query.set('search', params.search.trim());
      if (params.includeInactive !== false) query.set('includeInactive', '1');
      const qs = query.toString();
      const res = await authFetchJson<{
        success: boolean;
        data?: StoreItem[];
        pagination?: { page: number; limit: number; total: number; totalPages: number };
      }>(`${API.STORES}${qs ? `?${qs}` : ''}`);
      if (reqId !== loadReqId) return stores.value;
      stores.value = Array.isArray(res?.data) ? res.data : [];
      if (res?.pagination) {
        pagination.value = res.pagination;
      }
      return stores.value;
    } catch (err: unknown) {
      if (reqId !== loadReqId) return stores.value;
      errorCode.value = classifyError(err);
      error.value = extractErrorMessage(err, t('common.loadFailed', '加载失败'));
      return [];
    } finally {
      if (reqId === loadReqId) {
        loading.value = false;
      }
    }
  };

  const createStore = async (payload: StorePayload): Promise<StoreItem | null> => {
    try {
      const res = await authFetchJson<{ success: boolean; data?: StoreItem }>(API.STORES, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res?.success && res.data) {
        addToast({ message: t('member.storeCreateSuccess', '门店创建成功'), type: 'success' });
        publishDomainRefresh('stores');
        return res.data;
      }
      return null;
    } catch (err: unknown) {
      addToast({ message: extractErrorMessage(err, t('common.operationFailed', '操作失败')), type: 'error' });
      return null;
    }
  };

  const updateStore = async (id: string, payload: StorePayload): Promise<StoreItem | null> => {
    try {
      const res = await authFetchJson<{ success: boolean; data?: StoreItem }>(API.STORE_BY_ID(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res?.success && res.data) {
        addToast({ message: t('member.storeUpdateSuccess', '门店信息已更新'), type: 'success' });
        publishDomainRefresh('stores');
        return res.data;
      }
      return null;
    } catch (err: unknown) {
      addToast({ message: extractErrorMessage(err, t('common.operationFailed', '操作失败')), type: 'error' });
      return null;
    }
  };

  const deleteStore = async (id: string): Promise<boolean> => {
    try {
      const res = await authFetchJson<{ success: boolean }>(API.STORE_BY_ID(id), {
        method: 'DELETE',
      });
      if (res?.success) {
        addToast({ message: t('member.storeDeleteSuccess', '门店已删除'), type: 'success' });
        publishDomainRefresh('stores');
        return true;
      }
      return false;
    } catch (err: unknown) {
      addToast({ message: extractErrorMessage(err, t('common.operationFailed', '操作失败')), type: 'error' });
      return false;
    }
  };

  return {
    stores,
    loading,
    error,
    errorCode,
    pagination,
    loadStores,
    createStore,
    updateStore,
    deleteStore,
  };
}
