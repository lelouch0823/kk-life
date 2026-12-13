/**
 * 采购单明细与收货操作
 * =====================
 * 封装明细增删改、收货登记、收货冲销、缺口关闭等操作，统一幂等轮换、错误透出与领域刷新广播。
 *
 * @module composables/purchase-order/usePurchaseOrderItems
 */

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
  AddItemsPayload,
  RecordReceiptsPayload,
  CloseShortagesPayload,
} from './purchase-order-types';

export interface PurchaseOrderItemsDeps {
  authFetch: (url: string, options?: RequestInit) => Promise<Response>;
  addToast: AddToastFn;
  t: (key: string, fallback?: string) => string;
}

export interface PurchaseOrderWriteOptions {
  idempotencyKey?: string;
  silentToast?: boolean;
  skipRefreshBus?: boolean;
}

export function usePurchaseOrderItems({
  authFetch,
  addToast,
  t,
}: PurchaseOrderItemsDeps) {
  const { publishDomainRefresh } = useAppRefreshBus();
  const addItemsIdem = createIdempotencyKeyTracker(createPurchaseOrderIdempotencyKey);
  const receiptsIdem = createIdempotencyKeyTracker(createPurchaseOrderIdempotencyKey);
  const reversalIdem = createIdempotencyKeyTracker(createPurchaseOrderIdempotencyKey);
  const shortageIdem = createIdempotencyKeyTracker(createPurchaseOrderIdempotencyKey);

  const addItems = async (
    poId: string,
    items: AddItemsPayload[],
    options?: PurchaseOrderWriteOptions
  ): Promise<boolean> => {
    try {
      const idempotencyKey = addItemsIdem.resolve({ poId, items }, options?.idempotencyKey);
      const res = await authFetch(API.MANAGE_PURCHASE_ORDER_ITEMS(poId), {
        method: 'POST',
        headers: buildPurchaseOrderIdempotentJsonHeaders({ idempotencyKey }),
        body: JSON.stringify({ items }),
      });
      const json = (await res.json()) as ApiResponse;

      if (json.success) {
        addItemsIdem.reset();
        if (!options?.skipRefreshBus) {
          publishDomainRefresh('purchaseOrders', { action: 'addItems', poId });
        }
        if (!options?.silentToast) {
          addToast({ message: t('purchaseOrder.toast.itemsAdded'), type: 'success' });
        }
        return true;
      }
      addItemsIdem.reset();
      addToast({ message: json.error || t('common.operationFailed'), type: 'error' });
      return false;
    } catch (e: unknown) {
      if (isAbortError(e)) return false;
      if (isDefiniteClientRejection(e)) {
        addItemsIdem.reset();
      }
      console.error('addItems failed:', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
      return false;
    }
  };

  const updateItem = async (
    poId: string,
    itemId: string,
    updates: Record<string, unknown>
  ): Promise<boolean> => {
    try {
      const res = await authFetch(API.MANAGE_PURCHASE_ORDER_ITEM(poId, itemId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });
      const json = (await res.json()) as ApiResponse;

      if (json.success) {
        publishDomainRefresh('purchaseOrders', { action: 'updateItem', poId, itemId });
        addToast({
          message: t('purchaseOrder.toast.itemUpdated', '明细已更新'),
          type: 'success',
        });
        return true;
      }
      addToast({ message: json.error || t('common.operationFailed'), type: 'error' });
      return false;
    } catch (e: unknown) {
      if (isAbortError(e)) return false;
      console.error('updateItem failed:', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
      return false;
    }
  };

  const removeItem = async (
    poId: string,
    itemId: string,
    options?: Pick<PurchaseOrderWriteOptions, 'silentToast' | 'skipRefreshBus'>
  ): Promise<boolean> => {
    try {
      const res = await authFetch(API.MANAGE_PURCHASE_ORDER_ITEM(poId, itemId), {
        method: 'DELETE',
      });
      const json = (await res.json()) as ApiResponse;

      if (json.success) {
        if (!options?.skipRefreshBus) {
          publishDomainRefresh('purchaseOrders', { action: 'removeItem', poId, itemId });
        }
        if (!options?.silentToast) {
          addToast({ message: t('purchaseOrder.toast.itemRemoved'), type: 'success' });
        }
        return true;
      }
      addToast({ message: json.error || t('common.operationFailed'), type: 'error' });
      return false;
    } catch (e: unknown) {
      if (isAbortError(e)) return false;
      console.error('removeItem failed:', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
      return false;
    }
  };

  const recordReceipts = async (
    poId: string,
    payload: RecordReceiptsPayload,
    options?: PurchaseOrderWriteOptions
  ): Promise<unknown> => {
    try {
      const idempotencyKey = receiptsIdem.resolve({ poId, payload }, options?.idempotencyKey);
      const res = await authFetch(API.MANAGE_PURCHASE_ORDER_RECEIPTS(poId), {
        method: 'POST',
        headers: buildPurchaseOrderIdempotentJsonHeaders({ idempotencyKey }),
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as ApiResponse;

      if (json.success) {
        receiptsIdem.reset();
        if (!options?.skipRefreshBus) {
          publishDomainRefresh('purchaseOrders', { action: 'recordReceipts', poId });
        }
        if (!options?.silentToast) {
          addToast({
            message: t('purchaseOrder.toast.receiptsRecorded', '收货已登记'),
            type: 'success',
          });
        }
        return json.data;
      }
      receiptsIdem.reset();
      addToast({ message: json.error || t('common.operationFailed'), type: 'error' });
      return null;
    } catch (e: unknown) {
      if (isAbortError(e)) return null;
      if (isDefiniteClientRejection(e)) {
        receiptsIdem.reset();
      }
      console.error('recordReceipts failed:', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
      return null;
    }
  };

  const reverseReceipt = async (
    poId: string,
    receiptId: string,
    payload: Record<string, unknown> = {},
    options?: PurchaseOrderWriteOptions
  ): Promise<unknown> => {
    try {
      const idempotencyKey = reversalIdem.resolve(
        { poId, receiptId, payload },
        options?.idempotencyKey
      );
      const res = await authFetch(API.MANAGE_PURCHASE_ORDER_RECEIPT_REVERSAL(poId, receiptId), {
        method: 'POST',
        headers: buildPurchaseOrderIdempotentJsonHeaders({ idempotencyKey }),
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as ApiResponse;

      if (json.success) {
        reversalIdem.reset();
        if (!options?.skipRefreshBus) {
          publishDomainRefresh('purchaseOrders', { action: 'reverseReceipt', poId, receiptId });
        }
        if (!options?.silentToast) {
          addToast({
            message: t('purchaseOrder.toast.receiptReversed', '收货冲销已提交'),
            type: 'success',
          });
        }
        return json.data;
      }
      reversalIdem.reset();
      addToast({ message: json.error || t('common.operationFailed'), type: 'error' });
      return null;
    } catch (e: unknown) {
      if (isAbortError(e)) return null;
      if (isDefiniteClientRejection(e)) {
        reversalIdem.reset();
      }
      console.error('reverseReceipt failed:', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
      return null;
    }
  };

  const closeShortages = async (
    poId: string,
    payload: CloseShortagesPayload,
    options?: PurchaseOrderWriteOptions
  ): Promise<unknown> => {
    try {
      const idempotencyKey = shortageIdem.resolve({ poId, payload }, options?.idempotencyKey);
      const res = await authFetch(API.MANAGE_PURCHASE_ORDER_SHORTAGE_CLOSURES(poId), {
        method: 'POST',
        headers: buildPurchaseOrderIdempotentJsonHeaders({ idempotencyKey }),
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as ApiResponse;

      if (json.success) {
        shortageIdem.reset();
        if (!options?.skipRefreshBus) {
          publishDomainRefresh('purchaseOrders', { action: 'closeShortages', poId });
        }
        if (!options?.silentToast) {
          addToast({
            message: t('purchaseOrder.toast.shortageClosed', '待收数量已关闭'),
            type: 'success',
          });
        }
        return json.data;
      }
      shortageIdem.reset();
      addToast({ message: json.error || t('common.operationFailed'), type: 'error' });
      return null;
    } catch (e: unknown) {
      if (isAbortError(e)) return null;
      if (isDefiniteClientRejection(e)) {
        shortageIdem.reset();
      }
      console.error('closeShortages failed:', e);
      addToast({
        message: extractErrorMessage(e, t('common.operationFailed')),
        type: 'error',
      });
      return null;
    }
  };

  return {
    addItems,
    updateItem,
    removeItem,
    recordReceipts,
    reverseReceipt,
    closeShortages,
  };
}
