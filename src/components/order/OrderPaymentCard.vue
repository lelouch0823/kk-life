<template>
  <div class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4">
    <!-- 标题栏 -->
    <div class="mb-4 flex items-center justify-between gap-2">
      <h3 class="text-primary text-sm font-medium">{{ t('order.payment.title') }}</h3>
      <div v-if="canManage" class="flex items-center gap-3">
        <AppButton
          v-if="!showAddForm && refundableAmount > 0"
          data-testid="payment-open-refund"
          variant="link"
          size="sm"
          class="text-danger hover:text-danger/80"
          @click="openForm('refund')"
        >
          {{ t('order.payment.addRefund') }}
        </AppButton>
        <AppButton
          v-if="!showAddForm && !isPaymentBlocked"
          data-testid="payment-open-add"
          variant="link"
          size="sm"
          :disabled="safeSummary.outstanding <= 0"
          @click="openForm('payment')"
        >
          {{ t('order.payment.addPayment') }}
        </AppButton>
      </div>
    </div>

    <!-- 付款汇总 -->
    <div class="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
      <div class="rounded-lg bg-(--bg-secondary) p-3 text-center">
        <div class="text-xs text-(--text-secondary)">{{ t('order.payment.orderAmount') }}</div>
        <div data-testid="payment-order-amount" class="text-primary mt-1 text-lg font-semibold tabular-nums">
          {{ formatCurrency(safeSummary.orderAmount) }}
        </div>
      </div>
      <div class="rounded-lg bg-(--bg-secondary) p-3 text-center">
        <div class="text-xs text-(--text-secondary)">{{ t('order.payment.totalPaid') }}</div>
        <div data-testid="payment-total-paid" class="text-success mt-1 text-lg font-semibold tabular-nums">
          {{ formatCurrency(safeSummary.totalPaid) }}
        </div>
      </div>
      <div class="rounded-lg bg-(--bg-secondary) p-3 text-center">
        <div class="text-xs text-(--text-secondary)">{{ t('order.payment.refundable') }}</div>
        <div data-testid="payment-refundable" class="text-primary mt-1 text-lg font-semibold tabular-nums">
          {{ formatCurrency(refundableAmount) }}
        </div>
      </div>
      <div class="rounded-lg bg-(--bg-secondary) p-3 text-center">
        <div class="text-xs text-(--text-secondary)">{{ t('order.payment.outstanding') }}</div>
        <div
          data-testid="payment-outstanding"
          class="mt-1 text-lg font-semibold tabular-nums"
          :class="safeSummary.outstanding > 0 ? 'text-danger' : 'text-success'"
        >
          {{ formatCurrency(safeSummary.outstanding) }}
        </div>
      </div>
    </div>

    <!-- 终止态禁收款提示（已作废/已驳回仍可对已收款项执行退款） -->
    <div
      v-if="isPaymentBlocked"
      data-testid="payment-blocked-banner"
      class="mb-4 rounded-lg border border-(--border-color) bg-(--bg-muted)/60 p-3"
    >
      <p class="text-xs text-(--text-secondary)">
        {{ t('order.payment.blockedByStatus', '已作废或已驳回的订单不可新增收款，已收款项仍可发起退款。') }}
      </p>
    </div>

    <!-- 未付款警告 -->
    <div
      v-else-if="safeSummary.outstanding > 0"
      class="border-warning/30 mb-4 rounded-lg border bg-(--color-warning-bg)/60 p-3"
    >
      <p class="text-sm text-(--text-main)">{{ t('order.payment.outstandingWarning') }}</p>
    </div>

    <!-- 添加付款/退款表单 -->
    <div v-if="canManage && showAddForm" data-testid="payment-form" class="mb-4 rounded-2xl border border-(--border-color) p-4">
      <div
        data-testid="payment-form-title"
        class="mb-3 text-sm font-medium"
        :class="formMode === 'refund' ? 'text-danger' : 'text-primary'"
      >
        {{ formMode === 'refund' ? t('order.payment.refundTitle') : t('order.payment.addPayment') }}
      </div>
      <div class="space-y-3">
        <!-- 金额 -->
        <div>
          <label class="mb-1 block text-xs text-(--text-secondary)">
            {{ t('order.payment.amount') }} <span class="text-danger">*</span>
          </label>
          <AppInput
            v-model="form.amount"
            data-testid="payment-amount-input"
            type="number"
            inputmode="decimal"
            numeric
            min="0"
            step="0.01"
            :placeholder="t('order.payment.amountPlaceholder')"
            size="sm"
          />
        </div>

        <!-- 付款方式 -->
        <div>
          <label class="mb-1 block text-xs text-(--text-secondary)">
            {{ t('order.payment.method') }}
          </label>
          <Select
            v-model="form.method"
            :options="paymentMethods"
            size="sm"
          />
        </div>

        <!-- 参考编号 -->
        <div>
          <label class="mb-1 block text-xs text-(--text-secondary)">
            {{ t('order.payment.referenceNo') }}
          </label>
          <AppInput
            v-model="form.referenceNo"
            type="text"
            :placeholder="t('order.payment.referenceNoPlaceholder')"
            size="sm"
          />
        </div>

        <!-- 备注 -->
        <div>
          <label class="mb-1 block text-xs text-(--text-secondary)">
            {{ t('order.payment.notes') }}
          </label>
          <AppInput
            v-model="form.notes"
            textarea
            rows="2"
            :placeholder="t('order.payment.notesPlaceholder')"
            size="sm"
          />
        </div>

        <!-- 操作按钮 -->
        <div class="flex justify-end gap-2">
          <AppButton variant="ghost" size="sm" :disabled="adding" @click="cancelAdd">
            {{ t('common.cancel') }}
          </AppButton>
          <AppButton
            data-testid="payment-submit-btn"
            variant="primary"
            size="sm"
            :disabled="!isValid || adding"
            :loading="adding"
            :loading-text="t('common.submitting')"
            @click="handleSubmit"
          >
            {{ t('common.confirm') }}
          </AppButton>
        </div>
      </div>
    </div>

    <!-- 付款记录列表 -->
    <div v-if="payments.length > 0" class="space-y-2">
      <div
        v-for="payment in payments"
        :key="payment.id"
        class="flex items-center justify-between rounded-lg border border-(--border-color) p-3"
      >
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2">
            <span
              class="font-medium tabular-nums"
              :class="payment.type === 'refund' || Number(payment.amount) < 0 ? 'text-danger' : 'text-primary'"
            >
              {{ formatCurrency(payment.amount) }}
            </span>
            <span
              v-if="payment.type === 'refund' || Number(payment.amount) < 0"
              data-testid="payment-refund-badge"
              class="rounded bg-(--color-danger-bg) px-2 py-0.5 text-xs text-(--color-danger-text)"
            >
              {{ t('order.payment.refundBadge') }}
            </span>
            <span class="rounded bg-(--bg-secondary) px-2 py-0.5 text-xs text-(--text-secondary)">
              {{ getMethodLabel(payment.method) }}
            </span>
          </div>
          <div class="mt-1 flex items-center gap-2 text-xs text-(--text-secondary)">
            <span>{{ formatDate(payment.receivedAt) }}</span>
            <span v-if="payment.referenceNo">· {{ payment.referenceNo }}</span>
          </div>
          <div v-if="payment.notes" class="mt-1 text-xs text-(--text-secondary)">
            {{ payment.notes }}
          </div>
        </div>
        <AppButton
          v-if="canManage"
          variant="ghost"
          size="sm"
          class="ml-2 text-danger hover:text-danger/80"
          :disabled="deleting"
          @click="handleDelete(payment.id)"
        >
          {{ t('common.delete') }}
        </AppButton>
      </div>
    </div>

    <!-- 加载失败：必须与"暂无付款"区分，否则用户会重复录款 -->
    <div
      v-else-if="loadFailed"
      class="flex items-center justify-between rounded-lg border border-danger/30 bg-(--color-danger-bg) px-3 py-2.5"
    >
      <span class="text-sm text-(--color-danger-text)">
        {{ t('order.payment.loadFailed', '付款记录加载失败') }}
      </span>
      <AppButton variant="ghost" size="sm" :text="t('common.retry')" @click="loadPayments" />
    </div>

    <!-- 空状态 -->
    <div v-else-if="!loading" class="py-6 text-center text-sm text-(--text-secondary)">
      {{ t('order.payment.noPayments') }}
    </div>

    <!-- 加载状态 -->
    <div v-if="loading" class="py-4 text-center">
      <AppIcon name="spinner" class="mx-auto size-6 animate-spin text-primary" />
    </div>

    <ConfirmDialog
      v-model="confirmData.show"
      :title="confirmData.title"
      :message="confirmData.message"
      :type="confirmData.type"
      :loading="confirmData.loading"
      @confirm="handleConfirm"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import {
  usePayments,
  normalizePaymentSummary,
  type Payment,
  type PaymentSummary,
} from '@/composables/usePayments';
import { normalizeOrderStatus } from '@/utils/order-state-machine';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import Select from '@/components/ui/Select.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import { formatDate, formatCurrency } from '@/utils/formatters';
import { formatReadableLabel } from '@/utils/event-display';
import { useConfirmDialog } from '@/composables/useConfirmDialog';

type PaymentFormMode = 'payment' | 'refund';

interface PaymentFormState {
  amount: number | string;
  method: string;
  referenceNo: string;
  notes: string;
}

const props = withDefaults(
  defineProps<{
    orderId: string;
    orderStatus?: string;
    initialPayments?: Payment[] | null;
    initialSummary?: Partial<PaymentSummary> | null;
    canManage?: boolean;
  }>(),
  {
    orderStatus: '',
    initialPayments: null,
    initialSummary: null,
    canManage: true,
  }
);

const emit = defineEmits<{
  (e: 'payment-changed'): void;
}>();

const { t } = useI18n();

const {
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
} = usePayments(computed(() => props.orderId));

const showAddForm = ref(false);
const formMode = ref<PaymentFormMode>('payment');
const { confirmData, askConfirm, handleConfirm } = useConfirmDialog();
const form = ref<PaymentFormState>({
  amount: '',
  method: 'cash',
  referenceNo: '',
  notes: '',
});

const normalizedStatus = computed(() => normalizeOrderStatus(props.orderStatus));
const isPaymentBlocked = computed(() =>
  ['void', 'rejected'].includes(normalizedStatus.value)
);

const safeSummary = computed<PaymentSummary>(() =>
  normalizePaymentSummary(summary.value, payments.value)
);

const refundableAmount = computed(() =>
  Math.max(0, Math.round((safeSummary.value.paid - safeSummary.value.refunded) * 100) / 100)
);

function openForm(mode: PaymentFormMode): void {
  if (!props.canManage) return;
  if (mode === 'payment' && isPaymentBlocked.value) return;
  formMode.value = mode;
  showAddForm.value = true;
}

// 付款方式选项
const paymentMethods = computed(() => [
  { value: 'cash', label: t('order.payment.methods.cash') },
  { value: 'bank', label: t('order.payment.methods.bank') },
  { value: 'wechat', label: t('order.payment.methods.wechat') },
  { value: 'alipay', label: t('order.payment.methods.alipay') },
  { value: 'other', label: t('order.payment.methods.other') },
]);

const parsedAmount = computed(() => {
  const num = Number(form.value.amount);
  return Number.isFinite(num) ? num : 0;
});

// 表单验证（校验正数、两位小数精度与可收/可退上限）
const isValid = computed(() => {
  const amount = parsedAmount.value;
  if (amount <= 0) return false;
  if (Math.abs(amount * 100 - Math.round(amount * 100)) >= 1e-6) return false;
  if (formMode.value === 'refund') {
    return amount <= refundableAmount.value;
  }
  if (isPaymentBlocked.value) return false;
  return amount <= safeSummary.value.outstanding;
});

// 初始化快照数据（兼容后端订单详情暂未下发 paid/refunded 的场景）
if (Array.isArray(props.initialPayments)) {
  payments.value = props.initialPayments;
}
if (props.initialSummary) {
  summary.value = normalizePaymentSummary(props.initialSummary, payments.value);
}

/**
 * 取消添加并复位表单状态
 */
function cancelAdd(): void {
  resetPaymentIdempotency?.();
  showAddForm.value = false;
  formMode.value = 'payment';
  form.value = {
    amount: '',
    method: 'cash',
    referenceNo: '',
    notes: '',
  };
}

// 监听 orderId 变化：切单立即关闭并重置表单防止串单，随后拉取新单付款记录
watch(
  () => props.orderId,
  async (newId, oldId) => {
    if (oldId !== undefined && newId !== oldId) {
      cancelAdd();
    }
    if (newId) {
      await loadPayments();
    }
  },
  { immediate: true }
);

// 订单状态流转为作废/驳回时关闭收款模式表单
watch(isPaymentBlocked, (blocked) => {
  if (blocked && showAddForm.value && formMode.value === 'payment') {
    cancelAdd();
  }
});

/**
 * 获取付款方式标签
 */
function getMethodLabel(method: string): string {
  const labels: Record<string, string> = {
    cash: t('order.payment.methods.cash'),
    bank: t('order.payment.methods.bank'),
    wechat: t('order.payment.methods.wechat'),
    alipay: t('order.payment.methods.alipay'),
    other: t('order.payment.methods.other'),
  };
  return labels[method] || formatReadableLabel(method);
}

/**
 * 提交付款或退款
 */
async function handleSubmit(): Promise<void> {
  if (!props.canManage || !isValid.value || adding.value) return;

  const payload = {
    amount: Math.round(parsedAmount.value * 100) / 100,
    method: form.value.method,
    referenceNo: form.value.referenceNo || undefined,
    notes: form.value.notes || undefined,
  };
  const success =
    formMode.value === 'refund' ? await refundPayment(payload) : await addPayment(payload);

  if (success) {
    cancelAdd();
    emit('payment-changed');
  }
}

/**
 * 删除付款记录
 */
function handleDelete(paymentId: string): void {
  if (!props.canManage || deleting.value) return;
  askConfirm({
    title: t('common.confirmTitle'),
    message: t('order.payment.deleteConfirm'),
    type: 'warning',
    onConfirm: async () => {
      const success = await deletePayment(paymentId);
      if (success) {
        emit('payment-changed');
      }
    },
  });
}
</script>
