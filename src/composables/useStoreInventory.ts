/**
 * 门店本地库存、跨店动态可视开关与门店调拨 Composable
 * @module composables/useStoreInventory
 */
import { ref, type Ref } from 'vue';
import { API } from '@/utils/constants';
import { useAuth } from './useAuth';
import { useToast } from './useToast';
import { useI18n } from './useI18n';
import { isAppError } from '@/utils/app-error';
import { classifyError } from '@/utils/api-helpers';

export type CrossStoreVisibilityMode = 'off' | 'availability_only' | 'exact_quantity';

export type StoreTransferStatus =
  | 'requested'
  | 'approved'
  | 'in_transit'
  | 'received'
  | 'cancelled';

export interface StoreInventoryItem {
  storeId: string;
  variantId: string;
  productId: string;
  productName: string;
  brand?: string | null;
  sku?: string | null;
  price?: number | null;
  onHand: number;
  updatedAt?: number;
}

export interface StoreTransferItem {
  id: string;
  transferNo: string;
  fromStoreId: string;
  fromStoreName?: string | null;
  fromStoreCode?: string | null;
  toStoreId: string;
  toStoreName?: string | null;
  toStoreCode?: string | null;
  variantId: string;
  variantSku?: string | null;
  productId?: string | null;
  productName?: string | null;
  quantity: number;
  status: StoreTransferStatus;
  note?: string | null;
  cancelReason?: string | null;
  createdAt?: number;
  updatedAt?: number;
  dispatchedAt?: number | null;
  receivedAt?: number | null;
  cancelledAt?: number | null;
}

export interface StoreVariantOption {
  variantId: string;
  productId: string;
  productName: string;
  sku: string;
  label: string;
}

export interface AdjustStoreInventoryPayload {
  variantId: string;
  mode: 'set' | 'delta';
  quantity: number;
  note?: string;
}

export interface CreateStoreTransferPayload {
  fromStoreId: string;
  toStoreId: string;
  variantId: string;
  quantity: number;
  note?: string;
}

export function useStoreInventory() {
  const { authFetchJson } = useAuth();
  const { addToast } = useToast();
  const { t } = useI18n();

  const visibilityMode: Ref<CrossStoreVisibilityMode> = ref('off');
  const policyLoading = ref(false);
  const policySaving = ref(false);

  const inventoryItems: Ref<StoreInventoryItem[]> = ref([]);
  const inventoryLoading = ref(false);
  const inventoryError = ref('');
  const inventoryErrorCode: Ref<string | null> = ref(null);
  const inventoryPagination = ref({
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
  });

  const transfers: Ref<StoreTransferItem[]> = ref([]);
  const transfersLoading = ref(false);
  const transfersError = ref('');
  const transfersPagination = ref({
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1,
  });

  const transferPeers: Ref<
    Array<{ id: string; code: string; name: string; region?: string | null; hasLocalInventory: boolean }>
  > = ref([]);
  const variantSearchError = ref('');

  let inventoryReqId = 0;
  let transfersReqId = 0;

  const loadVisibilityPolicy = async (): Promise<CrossStoreVisibilityMode> => {
    policyLoading.value = true;
    try {
      const res = await authFetchJson<{
        success: boolean;
        data?: { visibilityMode?: CrossStoreVisibilityMode };
      }>(API.STORE_INVENTORY_POLICY);
      const mode = res?.data?.visibilityMode;
      if (mode === 'off' || mode === 'availability_only' || mode === 'exact_quantity') {
        visibilityMode.value = mode;
      }
      return visibilityMode.value;
    } catch {
      return visibilityMode.value;
    } finally {
      policyLoading.value = false;
    }
  };

  const updateVisibilityPolicy = async (
    nextMode: CrossStoreVisibilityMode
  ): Promise<CrossStoreVisibilityMode | null> => {
    policySaving.value = true;
    try {
      const res = await authFetchJson<{
        success: boolean;
        data?: { visibilityMode?: CrossStoreVisibilityMode };
      }>(API.STORE_INVENTORY_POLICY, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visibilityMode: nextMode }),
      });
      if (res?.success && res.data?.visibilityMode) {
        visibilityMode.value = res.data.visibilityMode;
        addToast({
          message: t('member.visibilityUpdateSuccess', '全局跨店库存可见性策略已更新'),
          type: 'success',
        });
        return visibilityMode.value;
      }
      return null;
    } catch (err: unknown) {
      const msg =
        (isAppError(err) && (err.data?.error || err.message)) ||
        t('common.operationFailed', '操作失败');
      addToast({ message: msg, type: 'error' });
      return null;
    } finally {
      policySaving.value = false;
    }
  };

  const loadStoreInventory = async (
    storeId: string,
    params: { page?: number; limit?: number; search?: string; onlyInStock?: boolean } = {}
  ): Promise<StoreInventoryItem[]> => {
    if (!storeId) return [];
    const reqId = ++inventoryReqId;
    inventoryLoading.value = true;
    inventoryError.value = '';
    inventoryErrorCode.value = null;
    try {
      const query = new URLSearchParams();
      if (params.page) query.set('page', String(params.page));
      if (params.limit) query.set('limit', String(params.limit));
      if (params.search?.trim()) query.set('search', params.search.trim());
      if (params.onlyInStock) query.set('onlyInStock', '1');
      const qs = query.toString();
      const res = await authFetchJson<{
        success: boolean;
        data?: StoreInventoryItem[];
        pagination?: { page: number; limit: number; total: number; totalPages: number };
      }>(`${API.STORE_INVENTORY(storeId)}${qs ? `?${qs}` : ''}`);
      if (reqId !== inventoryReqId) return inventoryItems.value;
      inventoryItems.value = Array.isArray(res?.data) ? res.data : [];
      if (res?.pagination) {
        inventoryPagination.value = res.pagination;
      }
      return inventoryItems.value;
    } catch (err: unknown) {
      if (reqId !== inventoryReqId) return inventoryItems.value;
      inventoryErrorCode.value = classifyError(err);
      inventoryError.value =
        (isAppError(err) && (err.data?.error || err.message)) || t('common.loadFailed', '加载失败');
      return [];
    } finally {
      if (reqId === inventoryReqId) {
        inventoryLoading.value = false;
      }
    }
  };

  const adjustStoreInventory = async (
    storeId: string,
    payload: AdjustStoreInventoryPayload
  ): Promise<{ storeId: string; variantId: string; onHand: number } | null> => {
    try {
      const res = await authFetchJson<{
        success: boolean;
        data?: { storeId: string; variantId: string; onHand: number };
      }>(API.STORE_INVENTORY(storeId), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res?.success && res.data) {
        addToast({
          message: t('member.storeInventoryAdjustSuccess', '门店现货库存已更新'),
          type: 'success',
        });
        return res.data;
      }
      return null;
    } catch (err: unknown) {
      const msg =
        (isAppError(err) && (err.data?.error || err.message)) ||
        t('common.operationFailed', '操作失败');
      addToast({ message: msg, type: 'error' });
      return null;
    }
  };

  const loadTransfers = async (
    params: { storeId?: string; status?: string; page?: number; limit?: number } = {}
  ): Promise<StoreTransferItem[]> => {
    const reqId = ++transfersReqId;
    transfersLoading.value = true;
    transfersError.value = '';
    try {
      const query = new URLSearchParams();
      if (params.storeId) query.set('storeId', params.storeId);
      if (params.status) query.set('status', params.status);
      if (params.page) query.set('page', String(params.page));
      if (params.limit) query.set('limit', String(params.limit));
      const qs = query.toString();
      const res = await authFetchJson<{
        success: boolean;
        data?: StoreTransferItem[];
        pagination?: { page: number; limit: number; total: number; totalPages: number };
      }>(`${API.STORE_TRANSFERS}${qs ? `?${qs}` : ''}`);
      if (reqId !== transfersReqId) return transfers.value;
      transfers.value = Array.isArray(res?.data) ? res.data : [];
      if (res?.pagination) {
        transfersPagination.value = res.pagination;
      }
      return transfers.value;
    } catch (err: unknown) {
      if (reqId !== transfersReqId) return transfers.value;
      transfersError.value =
        (isAppError(err) && (err.data?.error || err.message)) || t('common.loadFailed', '加载失败');
      return [];
    } finally {
      if (reqId === transfersReqId) {
        transfersLoading.value = false;
      }
    }
  };

  const loadTransferPeers = async () => {
    try {
      const res = await authFetchJson<{
        success: boolean;
        data?: Array<{
          id: string;
          code: string;
          name: string;
          region?: string | null;
          hasLocalInventory: boolean;
        }>;
      }>(API.STORE_TRANSFER_PEERS);
      transferPeers.value = Array.isArray(res?.data) ? res.data : [];
      return transferPeers.value;
    } catch {
      return transferPeers.value;
    }
  };

  const createTransfer = async (
    payload: CreateStoreTransferPayload
  ): Promise<StoreTransferItem | null> => {
    try {
      const res = await authFetchJson<{ success: boolean; data?: StoreTransferItem }>(
        API.STORE_TRANSFERS,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      if (res?.success && res.data) {
        addToast({
          message: t('member.transferCreateSuccess', '门店调拨单已创建'),
          type: 'success',
        });
        return res.data;
      }
      return null;
    } catch (err: unknown) {
      const msg =
        (isAppError(err) && (err.data?.error || err.message)) ||
        t('common.operationFailed', '操作失败');
      addToast({ message: msg, type: 'error' });
      return null;
    }
  };

  const transitionTransfer = async (
    id: string,
    action: 'approve' | 'dispatch' | 'receive' | 'cancel',
    reason?: string
  ): Promise<StoreTransferItem | null> => {
    try {
      const res = await authFetchJson<{ success: boolean; data?: StoreTransferItem }>(
        API.STORE_TRANSFER_ACTION(id, action),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reason ? { reason } : {}),
        }
      );
      if (res?.success && res.data) {
        const toastMap: Record<typeof action, string> = {
          approve: t('member.transferApproveSuccess', '调拨单已审批通过'),
          dispatch: t('member.transferDispatchSuccess', '已确认调出，调出门店现货已扣减'),
          receive: t('member.transferReceiveSuccess', '已确认签收，调入门店现货已入账'),
          cancel: t('member.transferCancelSuccess', '调拨单已取消'),
        };
        addToast({ message: toastMap[action], type: 'success' });
        return res.data;
      }
      return null;
    } catch (err: unknown) {
      const msg =
        (isAppError(err) && (err.data?.error || err.message)) ||
        t('common.operationFailed', '操作失败');
      addToast({ message: msg, type: 'error' });
      return null;
    }
  };

  /**
   * 通过门店专用脱敏规格接口按商品名或 SKU 检索规格（单次 SQL，无成本字段，店长可用）
   */
  const searchVariantOptions = async (keyword: string): Promise<StoreVariantOption[]> => {
    const trimmed = keyword.trim();
    variantSearchError.value = '';
    if (!trimmed) return [];
    try {
      const query = new URLSearchParams({
        search: trimmed,
        limit: '25',
      });
      const res = await authFetchJson<{
        success: boolean;
        data?: StoreVariantOption[];
      }>(`${API.STORE_VARIANTS_SEARCH}?${query.toString()}`);
      return Array.isArray(res?.data) ? res.data : [];
    } catch (err: unknown) {
      variantSearchError.value =
        (isAppError(err) && (err.data?.error || err.message)) || t('common.loadFailed', '加载失败');
      return [];
    }
  };

  return {
    visibilityMode,
    policyLoading,
    policySaving,
    inventoryItems,
    inventoryLoading,
    inventoryError,
    inventoryErrorCode,
    inventoryPagination,
    transfers,
    transfersLoading,
    transfersError,
    transfersPagination,
    transferPeers,
    variantSearchError,
    loadVisibilityPolicy,
    updateVisibilityPolicy,
    loadStoreInventory,
    adjustStoreInventory,
    loadTransfers,
    loadTransferPeers,
    createTransfer,
    transitionTransfer,
    searchVariantOptions,
  };
}
