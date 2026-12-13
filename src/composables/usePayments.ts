/**
 * 付款记录 Composable
 * ====================
 *
 * 处理订单付款记录的 CRUD 操作
 *
 * @module composables/usePayments
 */

import { ref, watch, type Ref } from 'vue';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import { API } from '@/utils/constants';
import { useAuth } from '@/composables/useAuth';
import { extractErrorMessage } from '@/utils/api-helpers';
import { createIdempotencyKeyTracker } from '@/utils/idempotency';
import { isDefiniteClientRejection } from '@/composables/useDomainCommand';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';

/** 付款记录接口 */
export interface Payment {
  id: string;
  orderId: string;
  amount: number;
  method: string;
  type?: string;
  referenceNo: string | null;
  notes: string | null;
  receivedAt: number;
  createdBy: string | null;
}

/** 付款汇总接口 */
export interface PaymentSummary {
  orderAmount: number;
  totalPaid: number;
  paid: number;
  refunded: number;
  outstanding: number;
}

/** 付款数据接口 */
export interface PaymentData {
  payments: Payment[];
  summary: PaymentSummary;
}

function toSafeMoney(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
}

function hasFiniteNumber(value: unknown): boolean {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
}

export function createEmptyPaymentSummary(): PaymentSummary {
  return {
    orderAmount: 0,
    totalPaid: 0,
    paid: 0,
    refunded: 0,
    outstanding: 0,
  };
}

/**
 * 归一化付款汇总：兼容订单详情接口暂未返回 paid/refunded 的场景，
 * 优先使用服务端显式字段，缺失时按 payments 列表正负流水或 totalPaid 安全推算，彻底杜绝 NaN。
 */
export function normalizePaymentSummary(
  rawSummary: Partial<PaymentSummary> | null | undefined,
  paymentsList: readonly Partial<Payment>[] = []
): PaymentSummary {
  const safeList = Array.isArray(paymentsList) ? paymentsList : [];
  let derivedPaid = 0;
  let derivedRefunded = 0;
  for (const item of safeList) {
    const amount = Number(item?.amount);
    if (!Number.isFinite(amount)) continue;
    if (item?.type === 'refund' || amount < 0) {
      derivedRefunded += Math.abs(amount);
    } else if (amount > 0) {
      derivedPaid += amount;
    }
  }
  derivedPaid = Math.round(derivedPaid * 100) / 100;
  derivedRefunded = Math.round(derivedRefunded * 100) / 100;

  const orderAmount = hasFiniteNumber(rawSummary?.orderAmount)
    ? Math.max(0, toSafeMoney(rawSummary?.orderAmount))
    : 0;
  const hasExplicitTotalPaid = hasFiniteNumber(rawSummary?.totalPaid);
  const totalPaid = hasExplicitTotalPaid
    ? toSafeMoney(rawSummary?.totalPaid)
    : toSafeMoney(derivedPaid - derivedRefunded);

  const paid = hasFiniteNumber(rawSummary?.paid)
    ? Math.max(0, toSafeMoney(rawSummary?.paid))
    : safeList.length > 0
      ? derivedPaid
      : Math.max(0, totalPaid);

  const refunded = hasFiniteNumber(rawSummary?.refunded)
    ? Math.max(0, toSafeMoney(rawSummary?.refunded))
    : safeList.length > 0
      ? derivedRefunded
      : 0;

  const outstanding = hasFiniteNumber(rawSummary?.outstanding)
    ? Math.max(0, toSafeMoney(rawSummary?.outstanding))
    : Math.max(0, toSafeMoney(orderAmount - totalPaid));

  return {
    orderAmount,
    totalPaid,
    paid,
    refunded,
    outstanding,
  };
}

export function usePayments(orderId: Ref<string | null>) {
  const { t } = useI18n();
  const { addToast } = useToast();
  const { authFetch } = useAuth();
  const { publishDomainRefresh } = useAppRefreshBus();

  const payments = ref<Payment[]>([]);
  const summary = ref<PaymentSummary>(createEmptyPaymentSummary());
  const loading = ref(false);
  const adding = ref(false);
  const deleting = ref(false);
  // 加载失败标记：付款记录拉取失败时卡片必须能区分"暂无付款"与
  // "加载失败"，否则管理员会把失败空态当成无付款而重复录款
  const loadFailed = ref(false);
  let loadRequestId = 0;
  const addPaymentIdem = createIdempotencyKeyTracker();
  const refundPaymentIdem = createIdempotencyKeyTracker();

  function resetPaymentIdempotency(): void {
    addPaymentIdem.reset();
    refundPaymentIdem.reset();
  }

  function resetOrderState(): void {
    loadRequestId += 1;
    resetPaymentIdempotency();
    payments.value = [];
    summary.value = createEmptyPaymentSummary();
    loadFailed.value = false;
    loading.value = false;
  }

  watch(orderId, (nextId, prevId) => {
    if (nextId !== prevId) {
      resetOrderState();
    }
  });

  /**
   * 加载付款记录（带 requestId 竞态守卫，防止切单后慢响应覆盖新订单）
   */
  async function loadPayments(): Promise<void> {
    const targetOrderId = orderId.value;
    if (!targetOrderId) {
      resetOrderState();
      return;
    }

    const requestId = ++loadRequestId;
    loading.value = true;
    try {
      const res = await authFetch(API.MANAGE_ORDER_PAYMENTS(targetOrderId));
      const data = await res.json();
      if (requestId !== loadRequestId || orderId.value !== targetOrderId) {
        return;
      }

      if (data.success) {
        const nextPayments = Array.isArray(data.data?.payments)
          ? (data.data.payments as Payment[])
          : [];
        payments.value = nextPayments;
        summary.value = normalizePaymentSummary(data.data?.summary, nextPayments);
        loadFailed.value = false;
      } else {
        loadFailed.value = true;
      }
    } catch {
      if (requestId !== loadRequestId || orderId.value !== targetOrderId) {
        return;
      }
      loadFailed.value = true;
    } finally {
      if (requestId === loadRequestId) {
        loading.value = false;
      }
    }
  }

  /**
   * 添加付款记录
   */
  async function addPayment(
    params: {
      amount: number;
      method: string;
      referenceNo?: string;
      notes?: string;
    },
    idempotencyKey?: string
  ): Promise<boolean> {
    const targetOrderId = orderId.value;
    if (!targetOrderId || adding.value) return false;

    const resolvedKey = addPaymentIdem.resolve(
      { action: 'addPayment', orderId: targetOrderId, params },
      idempotencyKey
    );
    adding.value = true;
    try {
      const res = await authFetch(API.MANAGE_ORDER_PAYMENTS(targetOrderId), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': resolvedKey,
        },
        body: JSON.stringify(params),
      });
      const data = await res.json();

      if (data.success) {
        addPaymentIdem.reset();
        addToast({ message: t('order.payment.addSuccess'), type: 'success' });
        publishDomainRefresh('orders', { action: 'payment_create', orderId: targetOrderId });
        if (orderId.value === targetOrderId) {
          await loadPayments();
        }
        return true;
      } else {
        addPaymentIdem.reset();
        addToast({
          message: data.error || data.message || t('common.operationFailed'),
          type: 'error',
        });
        return false;
      }
    } catch (e: unknown) {
      if (isDefiniteClientRejection(e)) {
        addPaymentIdem.reset();
      }
      addToast({ message: extractErrorMessage(e, t('common.networkError')), type: 'error' });
      return false;
    } finally {
      adding.value = false;
    }
  }

  /**
   * 添加退款记录（负额入账，服务端按可退净额校验）
   */
  async function refundPayment(
    params: {
      amount: number;
      method: string;
      referenceNo?: string;
      notes?: string;
    },
    idempotencyKey?: string
  ): Promise<boolean> {
    const targetOrderId = orderId.value;
    if (!targetOrderId || adding.value) return false;

    const resolvedKey = refundPaymentIdem.resolve(
      { action: 'refundPayment', orderId: targetOrderId, params },
      idempotencyKey
    );
    adding.value = true;
    try {
      const res = await authFetch(API.MANAGE_ORDER_REFUNDS(targetOrderId), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': resolvedKey,
        },
        body: JSON.stringify(params),
      });
      const data = await res.json();

      if (data.success) {
        refundPaymentIdem.reset();
        addToast({ message: t('order.payment.refundSuccess'), type: 'success' });
        publishDomainRefresh('orders', { action: 'payment_refund', orderId: targetOrderId });
        if (orderId.value === targetOrderId) {
          await loadPayments();
        }
        return true;
      } else {
        refundPaymentIdem.reset();
        addToast({
          message: data.error || data.message || t('common.operationFailed'),
          type: 'error',
        });
        return false;
      }
    } catch (e: unknown) {
      if (isDefiniteClientRejection(e)) {
        refundPaymentIdem.reset();
      }
      addToast({ message: extractErrorMessage(e, t('common.networkError')), type: 'error' });
      return false;
    } finally {
      adding.value = false;
    }
  }

  /**
   * 删除付款记录
   */
  async function deletePayment(paymentId: string): Promise<boolean> {
    const targetOrderId = orderId.value;
    if (!targetOrderId || deleting.value) return false;

    deleting.value = true;
    try {
      const res = await authFetch(
        API.MANAGE_ORDER_PAYMENT_DELETE(targetOrderId, paymentId),
        { method: 'DELETE' }
      );
      const data = await res.json();

      if (data.success) {
        addToast({ message: t('order.payment.deleteSuccess'), type: 'success' });
        publishDomainRefresh('orders', { action: 'payment_delete', orderId: targetOrderId });
        if (orderId.value === targetOrderId) {
          await loadPayments();
        }
        return true;
      } else {
        addToast({
          message: data.error || data.message || t('common.operationFailed'),
          type: 'error',
        });
        return false;
      }
    } catch (e: unknown) {
      addToast({ message: extractErrorMessage(e, t('common.networkError')), type: 'error' });
      return false;
    } finally {
      deleting.value = false;
    }
  }

  return {
    payments,
    summary,
    loading,
    adding,
    deleting,
    loadFailed,
    loadPayments,
    addPayment,
    refundPayment,
    deletePayment,
    resetPaymentIdempotency,
  };
}
