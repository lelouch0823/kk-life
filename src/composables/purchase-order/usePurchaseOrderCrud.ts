/**
 * 采购单 CRUD 操作
 * ==================
 * 封装创建、更新、状态变更、成本分摊等写操作，统一接入幂等追踪、错误透出与领域刷新总线。
 *
 * @module composables/purchase-order/usePurchaseOrderCrud
 */

import type { Ref } from 'vue';
import type { ApiResponse } from '../useResource';
import { API } from '@/utils/constants';
import {
  buildPurchaseOrderIdempotentJsonHeaders,
  createPurchaseOrderIdempotencyKey,
} from '@/utils/purchase-order-request';
import { createIdempotencyKeyTracker } from '@/utils/idempotency';
import { isDefiniteClientRejection } from '@/composables/useDomainCommand';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { isAbortError } from '@/utils/app-error';
import { extractErrorMessage, type AddToastFn } from '@/utils/api-helpers';
import type {
  PurchaseOrder,
  PurchaseOrderDetail,
} from './purchase-order-types';

export interface PurchaseOrderCrudDeps {
  authFetch: (url: string, options?: RequestInit) => Promise<Response>;
  addToast: AddToastFn;
  t: (key: string, fallback?: string) => string;
  detail: Ref<PurchaseOrderDetail | null>;
  canWriteThroughDetail: (purchaseOrderId: string) => boolean;
}

export function usePurchaseOrderCrud({
  authFetch,
  addToast,
  t,
  detail,
  canWriteThroughDetail,
}: PurchaseOrderCrudDeps) {
  const { publishDomainRefresh } = useAppRefreshBus();
  const createPoIdem = createIdempotencyKeyTracker(createPurchaseOrderIdempotencyKey);
  const createFromOrdersIdem = createIdempotencyKeyTracker(createPurchaseOrderIdempotencyKey);

  const resetCreateIdempotency = (): void => {
    createPoIdem.reset();
  };

  const resetCreateFromOrdersIdempotency = (): void => {
    createFromOrdersIdem.reset();
  };

  const createPO = async (
    data: Record<string, unknown>,
    options?: { idempotencyKey?: string }
  ): Promise<PurchaseOrder | null> => {
    const idempotencyKey = createPoIdem.resolve(data, options?.idempotencyKey);
    try {
      const res = await authFetch(API.MANAGE_PURCHASE_ORDERS, {
        method: 'POST',
        headers: buildPurchaseOrderIdempotentJsonHeaders({ idempotencyKey }),
        body: JSON.stringify(data),
      });
      const json = (await res.json()) as ApiResponse;

      if (json.success) {
        createPoIdem.reset();
        const created = (json.data !== undefined ? json.data : json) as PurchaseOrder;
        publishDomainRefresh('purchaseOrders', {
          action: 'create',
          poId: created?.id,
        });
        addToast({ message: t('purchaseOrder.toast.created'), type: 'success' });
        return created;
      }

      // 后端明确业务拒绝时轮换幂等键，避免同参重试被 failedReplay 永久锁死
      createPoIdem.reset();
      addToast({ message: json.error || t('common.operationFailed'), type: 'error' });
      return null;
    } catch (e: unknown) {
      if (isAbortError(e)) return null;
      if (isDefiniteClientRejection(e)) {
        createPoIdem.reset();
      }
      console.error('createPO failed:', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
      return null;
    }
  };

  const createFromOrders = async (
    orderIds: string[],
    poData: Record<string, unknown> = {},
    options?: { idempotencyKey?: string }
  ): Promise<PurchaseOrder | null> => {
    const uniqueOrderIds = [...new Set((orderIds || []).filter(Boolean))];
    const payload = { order_ids: uniqueOrderIds, ...poData };
    const idempotencyKey = createFromOrdersIdem.resolve(payload, options?.idempotencyKey);
    try {
      const res = await authFetch(API.MANAGE_PURCHASE_ORDER_FROM_ORDERS, {
        method: 'POST',
        headers: buildPurchaseOrderIdempotentJsonHeaders({ idempotencyKey }),
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as ApiResponse;

      if (json.success) {
        createFromOrdersIdem.reset();
        const created = json.data as PurchaseOrder;
        publishDomainRefresh('purchaseOrders', {
          action: 'createFromOrders',
          poId: created?.id,
        });
        addToast({ message: t('purchaseOrder.toast.createdFromOrders'), type: 'success' });
        return created;
      }

      createFromOrdersIdem.reset();
      addToast({ message: json.error || t('common.operationFailed'), type: 'error' });
      return null;
    } catch (e: unknown) {
      if (isAbortError(e)) return null;
      if (isDefiniteClientRejection(e)) {
        createFromOrdersIdem.reset();
      }
      console.error('createFromOrders failed:', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
      return null;
    }
  };

  const updatePO = async (id: string, updates: Record<string, unknown>): Promise<boolean> => {
    try {
      const res = await authFetch(API.MANAGE_PURCHASE_ORDER_BY_ID(id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      const json = (await res.json()) as ApiResponse;

      if (json.success) {
        if (canWriteThroughDetail(id) && json.data) {
          detail.value = json.data as PurchaseOrderDetail;
        }
        publishDomainRefresh('purchaseOrders', { action: 'update', poId: id });
        addToast({ message: t('purchaseOrder.toast.updated'), type: 'success' });
        return true;
      }
      addToast({ message: json.error || t('common.operationFailed'), type: 'error' });
      return false;
    } catch (e: unknown) {
      if (isAbortError(e)) return false;
      console.error('updatePO failed:', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
      return false;
    }
  };

  const updateStatus = async (id: string, newStatus: string): Promise<boolean> => {
    try {
      const res = await authFetch(API.MANAGE_PURCHASE_ORDER_STATUS(id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus }),
      });
      const json = (await res.json()) as ApiResponse;

      if (json.success) {
        const data = json.data as { message?: string };
        publishDomainRefresh('purchaseOrders', {
          action: 'updateStatus',
          poId: id,
          status: newStatus,
        });
        addToast({
          message: data?.message || t('purchaseOrder.toast.statusUpdated'),
          type: 'success',
        });
        return true;
      }
      addToast({ message: json.error || t('common.operationFailed'), type: 'error' });
      return false;
    } catch (e: unknown) {
      if (isAbortError(e)) return false;
      console.error('updateStatus failed:', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
      return false;
    }
  };

  const allocateCosts = async (poId: string): Promise<boolean> => {
    try {
      const res = await authFetch(API.MANAGE_PURCHASE_ORDER_ALLOCATE(poId), {
        method: 'POST',
      });
      const json = (await res.json()) as ApiResponse & { allocated?: boolean };

      if (json.success) {
        const responseData = json.data as (PurchaseOrderDetail & { allocated?: boolean }) | undefined;
        const explicitlySkipped =
          json.allocated === false || responseData?.allocated === false;

        if (explicitlySkipped) {
          addToast({
            message: t(
              'purchaseOrder.toast.allocateNoReceived',
              '当前采购单尚无已收货数量，未执行成本分摊'
            ),
            type: 'warning',
          });
          return false;
        }

        if (canWriteThroughDetail(poId) && responseData) {
          detail.value = responseData;
        }
        publishDomainRefresh('purchaseOrders', { action: 'allocateCosts', poId });
        addToast({ message: t('purchaseOrder.toast.allocated'), type: 'success' });
        return true;
      }
      addToast({ message: json.error || t('common.operationFailed'), type: 'error' });
      return false;
    } catch (e: unknown) {
      if (isAbortError(e)) return false;
      console.error('allocateCosts failed:', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
      return false;
    }
  };

  return {
    createPO,
    createFromOrders,
    updatePO,
    updateStatus,
    allocateCosts,
    resetCreateIdempotency,
    resetCreateFromOrdersIdempotency,
  };
}
