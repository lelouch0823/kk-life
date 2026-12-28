<template>
  <div class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4 shadow-card">
    <div class="flex items-start justify-between gap-4">
      <div class="min-w-0 flex-1">
        <p class="mb-1 truncate font-mono text-xs text-(--text-secondary)">{{ orderNo }}</p>
        <h2
          class="truncate text-lg font-bold text-(--text-main)"
          :title="productName || t('order.form.productName')"
        >
          {{ productName || t('order.form.productName') }}
        </h2>
        <div class="mt-2">
          <OrderProcurementBadge :status="procurementStatus" preset="detail" />
          <OrderDeliveryStatusBadge
            v-if="deliveryStatus && deliveryStatus !== 'not_shipped'"
            :status="deliveryStatus"
            preset="detail"
            class="mt-2"
          />
        </div>
        <div
          v-if="showDeliveryConfirmationBlock"
          class="mt-3 rounded-xl border border-success/20 bg-(--color-success-bg) px-3 py-3"
        >
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0">
              <p class="text-xs font-semibold tracking-wide text-(--color-success-text) uppercase">
                {{ t('order.detail.deliveryConfirmationTitle', 'Delivery Confirmation') }}
              </p>
              <p v-if="deliveryConfirmedAt" class="mt-1 text-sm text-(--text-main)">
                {{ formatTime(deliveryConfirmedAt) }}
                <span v-if="deliveryConfirmedBy" class="text-(--text-secondary)">
                  · {{ deliveryConfirmedBy }}
                </span>
              </p>
              <p v-else class="mt-1 text-sm text-(--text-secondary)">
                {{
                  t(
                    'order.detail.deliveryConfirmationHint',
                    'Confirm this after the customer has actually received the shipment.'
                  )
                }}
              </p>
              <p
                v-if="deliveryNote"
                class="mt-1 text-xs break-words whitespace-pre-wrap text-(--text-secondary)"
              >
                {{ deliveryNote }}
              </p>
            </div>
            <AppButton
              v-if="canConfirmDelivery"
              variant="outline"
              size="sm"
              data-testid="confirm-delivery-button"
              class="border-success/20 bg-(--color-success-bg) text-(--color-success-text) hover:opacity-90"
              :disabled="deliveryConfirmPending"
              @click="$emit('confirm-delivery')"
            >
              {{ t('order.detail.deliveryConfirmAction', 'Confirm Delivery') }}
            </AppButton>
          </div>
        </div>
      </div>
      <StatusBadge class="shrink-0" :variant="getStatusVariant(normalizedStatus)" size="md" dot>
        {{ formatOrderStatusLabel(t, normalizedStatus) }}
      </StatusBadge>
    </div>

    <!-- 终止态提示横幅（void / rejected 不渲染满格打勾流程条） -->
    <div
      v-if="isTerminatedStatus"
      data-testid="order-terminated-banner"
      class="mt-5 flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-xs"
      :class="
        normalizedStatus === 'void'
          ? 'border-danger/30 bg-(--color-danger-bg) text-(--color-danger-text)'
          : 'border-warning/30 bg-(--color-warning-bg) text-(--color-warning-text)'
      "
    >
      <AppIcon
        :name="normalizedStatus === 'void' ? 'no-symbol' : 'exclamation-triangle'"
        class="mt-0.5 size-4 shrink-0"
      />
      <p class="leading-relaxed">
        {{
          normalizedStatus === 'void'
            ? t('order.detail.voidBanner', '该订单已作废，不再继续履约流程。')
            : t('order.detail.rejectedBanner', '该订单已被驳回，修改后可重新提交审核。')
        }}
      </p>
    </div>

    <!-- 状态流程条（fulfilled 为终格，已排除 void / rejected / delivered） -->
    <div v-else data-testid="order-status-stepper" class="@container relative mt-6">
      <div
        class="absolute top-3 h-0.5 bg-(--border-color)"
        :style="{ left: trackInset, right: trackInset }"
      >
        <div
          class="bg-primary h-full transition-all duration-300"
          :style="{ width: progressWidth }"
        ></div>
      </div>
      <ol
        class="relative grid gap-1"
        :style="{ gridTemplateColumns: `repeat(${statusSteps.length}, minmax(0, 1fr))` }"
      >
        <li
          v-for="(step, index) in statusSteps"
          :key="step"
          class="flex min-w-0 flex-col items-center"
        >
          <div
            class="flex size-6 shrink-0 items-center justify-center rounded-full border-2 text-xs font-medium transition-all"
            :class="
              index <= currentStepIndex
                ? 'bg-primary border-primary text-(--text-inverse)'
                : 'border-(--border-hover) bg-(--bg-card) text-(--text-secondary)'
            "
          >
            <AppIcon
              v-if="index < currentStepIndex || (normalizedStatus === 'fulfilled' && index === currentStepIndex)"
              name="check"
              class="size-3 stroke-3"
            />
            <span v-else>{{ index + 1 }}</span>
          </div>
          <span
            class="mt-1.5 w-full text-center text-[10px] leading-tight tracking-tight break-words whitespace-normal @sm:text-[11px] @md:text-xs"
            :class="
              index <= currentStepIndex ? 'text-primary font-medium' : 'text-(--text-secondary)'
            "
          >
            {{ formatOrderStatusLabel(t, step) }}
          </span>
        </li>
      </ol>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { formatTime } from '@/utils/formatters';
import { STATUS_OPTIONS, getStatusVariant } from '@/utils/status';
import { normalizeOrderStatus } from '@/utils/order-state-machine';
import AppButton from '@/components/ui/AppButton.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import OrderProcurementBadge from './OrderProcurementBadge.vue';
import OrderDeliveryStatusBadge from './OrderDeliveryStatusBadge.vue';
import { formatOrderStatusLabel } from '@/utils/display-labels';

const props = defineProps({
  orderNo: {
    type: String,
    required: true,
  },
  productName: {
    type: String,
    default: '',
  },
  status: {
    type: String,
    required: true,
  },
  procurementStatus: {
    type: String,
    default: 'none',
  },
  deliveryStatus: {
    type: String,
    default: 'not_shipped',
  },
  canConfirmDelivery: {
    type: Boolean,
    default: false,
  },
  deliveryConfirmPending: {
    type: Boolean,
    default: false,
  },
  deliveryConfirmedAt: {
    type: Number,
    default: null,
  },
  deliveryConfirmedBy: {
    type: String,
    default: '',
  },
  deliveryNote: {
    type: String,
    default: '',
  },
  quantity: {
    type: Number,
    default: 1,
  },
});

defineEmits(['confirm-delivery']);

const { t } = useI18n();

// 主流程步骤：fulfilled 为终格，排除终止态 void/rejected 及别名 delivered
const statusSteps = STATUS_OPTIONS.filter(
  (s) => s !== 'rejected' && s !== 'delivered' && s !== 'void'
);

const normalizedStatus = computed(() => normalizeOrderStatus(props.status) || 'pending');
const isTerminatedStatus = computed(() => ['void', 'rejected'].includes(normalizedStatus.value));

const currentStepIndex = computed(() => {
  const idx = statusSteps.indexOf(normalizedStatus.value);
  return idx >= 0 ? idx : 0;
});

const showDeliveryConfirmationBlock = computed(
  () =>
    props.canConfirmDelivery ||
    Boolean(props.deliveryConfirmedAt) ||
    Boolean(String(props.deliveryNote || '').trim()) ||
    props.deliveryStatus === 'delivered' ||
    props.deliveryStatus === 'returned'
);

const trackInset = computed(() => `${100 / (statusSteps.length * 2)}%`);

const progressWidth = computed(() => {
  const total = Math.max(statusSteps.length - 1, 1);
  return `${(currentStepIndex.value / total) * 100}%`;
});
</script>
