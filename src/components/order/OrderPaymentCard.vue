<template>
  <div class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4">
    <!-- 标题栏 -->
    <div class="mb-4 flex items-center justify-between">
      <h3 class="text-primary text-sm font-medium">{{ t('order.payment.title') }}</h3>
      <div class="flex items-center gap-3">
        <AppButton
          v-if="!showAddForm && summary.paid > summary.refunded"
          variant="link"
          size="sm"
          class="text-danger hover:text-danger/80"
          @click="openForm('refund')"
        >
          {{ t('order.payment.addRefund') }}
        </AppButton>
        <AppButton v-if="!showAddForm" variant="link" size="sm" @click="openForm('payment')">
          {{ t('order.payment.addPayment') }}
        </AppButton>
      </div>
    </div>

    <!-- 付款汇总 -->
    <div class="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
      <div class="rounded-lg bg-(--bg-secondary) p-3 text-center">
        <div class="text-xs text-(--text-secondary)">{{ t('order.payment.orderAmount') }}</div>
        <div class="text-primary mt-1 text-lg font-semibold">
          {{ formatCurrency(summary.orderAmount) }}
        </div>
      </div>
      <div class="rounded-lg bg-(--bg-secondary) p-3 text-center">
        <div class="text-xs text-(--text-secondary)">{{ t('order.payment.totalPaid') }}</div>
        <div class="text-success mt-1 text-lg font-semibold">
          {{ formatCurrency(summary.totalPaid) }}
        </div>
      </div>
      <div class="rounded-lg bg-(--bg-secondary) p-3 text-center">
        <div class="text-xs text-(--text-secondary)">{{ t('order.payment.refundable') }}</div>
        <div class="text-primary mt-1 text-lg font-semibold">
          {{ formatCurrency(Math.round((Number(summary.paid) - Number(summary.refunded)) * 100) / 100) }}
        </div>
      </div>
      <div class="rounded-lg bg-(--bg-secondary) p-3 text-center">
        <div class="text-xs text-(--text-secondary)">{{ t('order.payment.outstanding') }}</div>
        <div
          class="mt-1 text-lg font-semibold"
          :class="summary.outstanding > 0 ? 'text-danger' : 'text-success'"
        >
          {{ formatCurrency(summary.outstanding) }}
        </div>
      </div>
    </div>

    <!-- 未付款警告 -->
    <div
      v-if="summary.outstanding > 0"
      class="border-warning/30 mb-4 rounded-lg border bg-(--color-warning-bg)/60 p-3"
    >
      <p class="text-sm text-(--text-main)">{{ t('order.payment.outstandingWarning') }}</p>
    </div>

    <!-- 添加付款/退款表单 -->
    <div v-if="showAddForm" class="mb-4 rounded-2xl border border-(--border-color) p-4">
      <div class="mb-3 text-sm font-medium" :class="formMode === 'refund' ? 'text-danger' : 'text-primary'">
        {{ formMode === 'refund' ? t('order.payment.refundTitle') : t('order.payment.addPayment') }}
      </div>
      <div class="space-y-3">
        <!-- 金额 -->
        <div>
          <label class="mb-1 block text-xs text-(--text-secondary)">
            {{ t('order.payment.amount') }} <span class="text-danger">*</span>
          </label>
          <AppInput
            v-model.number="form.amount"
            type="number"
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
          <AppButton variant="ghost" size="sm" @click="cancelAdd">
            {{ t('common.cancel') }}
          </AppButton>
          <AppButton
            variant="primary"
            size="sm"
            :disabled="!isValid"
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
              class="font-medium"
              :class="payment.type === 'refund' || Number(payment.amount) < 0 ? 'text-danger' : 'text-primary'"
            >
              {{ formatCurrency(payment.amount) }}
            </span>
            <span
              v-if="payment.type === 'refund' || Number(payment.amount) < 0"
              class="rounded bg-(--color-danger-bg, rgba(220,38,38,0.1)) px-2 py-0.5 text-xs text-danger"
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
          variant="ghost"
          size="sm"
          class="ml-2 text-danger hover:text-danger/80"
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
      <div
        class="border-primary mx-auto h-6 w-6 animate-spin rounded-full border-2 border-t-transparent"
      />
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

<script setup>
import { ref, computed, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { usePayments } from '@/composables/usePayments';
import AppButton from '@/components/ui/AppButton.vue';
import AppInput from '@/components/ui/AppInput.vue';
import Select from '@/components/ui/Select.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import { formatDate, formatCurrency } from '@/utils/formatters';
import { formatReadableLabel } from '@/utils/event-display';
import { useConfirmDialog } from '@/composables/useConfirmDialog';

const props = defineProps({
  orderId: { type: String, required: true },
  initialPayments: { type: Array, default: null },
  initialSummary: { type: Object, default: null },
});

const emit = defineEmits(['payment-changed']);

const { t } = useI18n();

const {
  payments,
  summary,
  loading,
  adding,
  loadFailed,
  loadPayments,
  addPayment,
  refundPayment,
  deletePayment,
  resetPaymentIdempotency,
} = usePayments(computed(() => props.orderId));

const showAddForm = ref(false);
const formMode = ref<'payment' | 'refund'>('payment');
const { confirmData, askConfirm, handleConfirm } = useConfirmDialog();
const form = ref({
  amount: 0,
  method: 'cash',
  referenceNo: '',
  notes: '',
});

function openForm(mode) {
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

// 表单验证
const isValid = computed(() => {
  if (form.value.amount <= 0) return false;
  return formMode.value === 'refund'
    ? form.value.amount <= Math.max(summary.value.paid - summary.value.refunded, 0)
    : form.value.amount <= summary.value.outstanding;
});

// 初始化数据
if (props.initialPayments) {
  payments.value = props.initialPayments;
}
if (props.initialSummary) {
  summary.value = props.initialSummary;
}

// 监听 orderId 变化重新加载
watch(
  () => props.orderId,
  async (newId) => {
    if (newId) {
      await loadPayments();
    }
  },
  { immediate: true }
);

/**
 * 获取付款方式标签
 */
function getMethodLabel(method) {
  const labels = {
    cash: t('order.payment.methods.cash'),
    bank: t('order.payment.methods.bank'),
    wechat: t('order.payment.methods.wechat'),
    alipay: t('order.payment.methods.alipay'),
    other: t('order.payment.methods.other'),
  };
  return labels[method] || formatReadableLabel(method);
}

/**
 * 取消添加
 */
function cancelAdd() {
  resetPaymentIdempotency?.();
  showAddForm.value = false;
  formMode.value = 'payment';
  form.value = {
    amount: 0,
    method: 'cash',
    referenceNo: '',
    notes: '',
  };
}

/**
 * 提交付款
 */
async function handleSubmit() {
  if (!isValid.value) return;

  const payload = {
    amount: form.value.amount,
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
async function handleDelete(paymentId) {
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
