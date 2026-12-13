<template>
  <PrintTemplate :title="t('order.detail.title', '订单详情')" class="print-view">
    <template #header-right>
      <div
        class="inline-block rounded-sm border-2 px-4 py-1 font-bold uppercase"
        :style="{ borderColor: accentColor, color: accentColor }"
      >
        {{ formatOrderStatusLabel(t, order.status) }}
      </div>
    </template>

    <template #title-meta>
      <div class="space-y-0.5 text-right">
        <p>
          {{ t('order.orderNo') }}:
          <span class="ml-2 font-mono text-base font-bold text-black">{{ order.orderNo }}</span>
        </p>
        <p>
          {{ t('order.createdAt') }}:
          <span class="ml-2 text-black">{{ formatTime(order.createdAt) }}</span>
        </p>
      </div>
    </template>

    <!-- 订单信息网格 -->
    <div class="mb-8 break-inside-avoid">
      <h2
        class="mb-3 border-b border-(--border-color) pb-1 text-sm font-bold tracking-wide text-(--text-muted) uppercase"
      >
        {{ t('order.detail.currentInfo') }}
      </h2>
      <dl class="grid grid-cols-2 gap-x-12 gap-y-4 text-sm">
        <div class="grid grid-cols-[80px_1fr]">
          <dt class="text-(--text-secondary)">{{ t('order.form.productName') }}</dt>
          <dd data-testid="print-field-name" class="font-medium text-black">{{ displayData.name || '-' }}</dd>
        </div>
        <div class="grid grid-cols-[80px_1fr]">
          <dt class="text-(--text-secondary)">{{ t('order.form.quantity') }}</dt>
          <dd data-testid="print-field-quantity" class="font-medium text-black">{{ orderQuantity }}</dd>
        </div>
        <div class="grid grid-cols-[80px_1fr]">
          <dt class="text-(--text-secondary)">{{ t('order.form.brand') }}</dt>
          <dd data-testid="print-field-brand" class="font-medium text-black">{{ displayData.brand || '-' }}</dd>
        </div>
        <div class="grid grid-cols-[80px_1fr]">
          <dt class="text-(--text-secondary)">{{ t('order.form.series') }}</dt>
          <dd data-testid="print-field-series" class="font-medium text-black">{{ displayData.series || '-' }}</dd>
        </div>
        <div class="grid grid-cols-[80px_1fr]">
          <dt class="text-(--text-secondary)">{{ t('order.form.sku') }}</dt>
          <dd data-testid="print-field-sku" class="font-mono font-medium text-black">{{ displayData.sku || '-' }}</dd>
        </div>
        <div class="grid grid-cols-[80px_1fr]">
          <dt class="text-(--text-secondary)">{{ t('order.form.expectedArrival') }}</dt>
          <dd data-testid="print-field-deadline" class="font-medium text-black">{{ formattedDeadline }}</dd>
        </div>
        <div class="grid grid-cols-[80px_1fr]">
          <dt class="text-(--text-secondary)">{{ t('order.form.size') }}</dt>
          <dd data-testid="print-field-size" class="font-medium text-black">{{ displayData.size || '-' }}</dd>
        </div>
        <div class="grid grid-cols-[80px_1fr]">
          <dt class="text-(--text-secondary)">{{ t('order.form.color') }}</dt>
          <dd data-testid="print-field-color" class="font-medium text-black">{{ displayData.color || '-' }}</dd>
        </div>
        <div class="grid grid-cols-[80px_1fr]">
          <dt class="text-(--text-secondary)">{{ t('order.form.material') }}</dt>
          <dd data-testid="print-field-material" class="font-medium text-black">{{ displayData.material || '-' }}</dd>
        </div>
        <div class="col-span-2 mt-2 border-t border-dashed border-(--border-color) pt-2">
          <dt class="mb-1 text-xs text-(--text-secondary)">{{ t('order.form.remark') }}</dt>
          <dd
            data-testid="print-field-remark"
            class="rounded border border-(--border-color) bg-(--bg-muted) p-3 text-sm leading-relaxed text-black"
          >
            {{ displayData.remark || '-' }}
          </dd>
        </div>
      </dl>
    </div>

    <!-- 客户、销售员与物流信息 -->
    <div
      v-if="hasCustomerInfo || hasSalespersonInfo || hasLogisticsInfo"
      class="mb-8 grid grid-cols-1 gap-4 break-inside-avoid sm:grid-cols-2"
    >
      <div
        v-if="hasCustomerInfo"
        data-testid="print-customer-info"
        class="rounded border border-(--border-color) p-3 text-sm"
      >
        <h3 class="mb-2 text-xs font-bold tracking-wide text-(--text-muted) uppercase">
          {{ t('order.print.customerInfo', '客户信息') }}
        </h3>
        <p class="font-semibold text-black">{{ order.customer.name }}</p>
        <p v-if="order.customer.company" class="mt-0.5 text-xs text-(--text-secondary)">
          {{ order.customer.company }}
        </p>
        <p v-if="order.customer.phone" class="mt-0.5 font-mono text-xs text-(--text-secondary)">
          {{ order.customer.phone }}
        </p>
      </div>

      <div
        v-if="hasSalespersonInfo"
        data-testid="print-salesperson-info"
        class="rounded border border-(--border-color) p-3 text-sm"
      >
        <h3 class="mb-2 text-xs font-bold tracking-wide text-(--text-muted) uppercase">
          {{ t('order.print.salesInfo', '销售与门店') }}
        </h3>
        <p class="font-semibold text-black">{{ salespersonDisplayName }}</p>
        <p v-if="salespersonStoreName" class="mt-0.5 text-xs text-(--text-secondary)">
          {{ salespersonStoreName }}
        </p>
        <p v-if="order.salesperson?.phone" class="mt-0.5 font-mono text-xs text-(--text-secondary)">
          {{ order.salesperson.phone }}
        </p>
      </div>

      <div
        v-if="hasLogisticsInfo"
        data-testid="print-logistics-info"
        class="rounded border border-(--border-color) p-3 text-sm sm:col-span-2"
      >
        <h3 class="mb-1 text-xs font-bold tracking-wide text-(--text-muted) uppercase">
          {{ t('order.print.logisticsInfo', '物流信息') }}
        </h3>
        <p class="font-mono text-sm text-black">
          {{ logisticsSummaryText }}
        </p>
      </div>
    </div>

    <!-- 金额与收款汇总 -->
    <div v-if="hasPaymentSummary" data-testid="print-payment-summary" class="mb-8 break-inside-avoid">
      <h2
        class="mb-3 border-b border-(--border-color) pb-1 text-sm font-bold tracking-wide text-(--text-muted) uppercase"
      >
        {{ t('order.print.paymentSummary', '金额与收款汇总') }}
      </h2>
      <div class="grid grid-cols-3 gap-4 rounded border border-(--border-color) p-3 text-sm">
        <div>
          <p class="text-xs text-(--text-secondary)">{{ t('order.payment.orderAmount') }}</p>
          <p class="mt-1 font-mono font-semibold text-black">
            {{ formatCurrency(paymentSummary.orderAmount) }}
          </p>
        </div>
        <div>
          <p class="text-xs text-(--text-secondary)">{{ t('order.payment.totalPaid') }}</p>
          <p class="mt-1 font-mono font-semibold text-black">
            {{ formatCurrency(paymentSummary.totalPaid) }}
          </p>
        </div>
        <div>
          <p class="text-xs text-(--text-secondary)">{{ t('order.payment.outstanding') }}</p>
          <p class="mt-1 font-mono font-semibold text-black">
            {{ formatCurrency(paymentSummary.outstanding) }}
          </p>
        </div>
      </div>
    </div>

    <div v-if="orderLines.length > 0" class="mb-8 break-inside-avoid">
      <h2
        class="mb-3 border-b border-(--border-color) pb-1 text-sm font-bold tracking-wide text-(--text-muted) uppercase"
      >
        {{ t('order.detail.lineItems', '订单行') }}
      </h2>
      <div class="space-y-3">
        <div
          v-for="(line, index) in orderLines"
          :key="line.id || index"
          class="rounded border border-(--border-color) p-3"
        >
          <div class="flex items-start justify-between gap-3">
            <div>
              <p class="font-semibold text-black">{{ line.snapshotName || '-' }}</p>
              <p class="mt-1 text-xs text-(--text-secondary)">
                {{ t('order.print.lineIndex', '第 {index} 项', { index: index + 1 }) }}
                <span v-if="line.sku" class="ml-1 font-mono">· {{ line.sku }}</span>
                <span v-if="line.specSummary" class="ml-1">· {{ line.specSummary }}</span>
              </p>
            </div>
            <OrderLineProcurementState :status="line.displayStatus" />
          </div>
          <div class="mt-3 grid grid-cols-5 gap-3 text-xs">
            <div>
              <p class="text-(--text-secondary)">{{ t('order.detail.orderedQty', '下单') }}</p>
              <p class="mt-1 font-semibold text-black">{{ line.orderedQuantity }}</p>
            </div>
            <div>
              <p class="text-(--text-secondary)">{{ t('order.detail.procuredQty', '已采') }}</p>
              <p class="mt-1 font-semibold text-black">{{ line.procuredQuantity }}</p>
            </div>
            <div>
              <p class="text-(--text-secondary)">{{ t('order.detail.receivedQty', '到货') }}</p>
              <p class="mt-1 font-semibold text-black">{{ line.receivedQuantity }}</p>
            </div>
            <div>
              <p class="text-(--text-secondary)">{{ t('order.detail.shippedQty', '出货') }}</p>
              <p class="mt-1 font-semibold text-black">{{ line.shippedQuantity }}</p>
            </div>
            <div>
              <p class="text-(--text-secondary)">{{ t('order.detail.cancelledQty', '取消') }}</p>
              <p class="mt-1 font-semibold text-black">{{ line.cancelledQuantity }}</p>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 图片区域 -->
    <div v-if="order.files && order.files.length > 0" class="mb-8 break-inside-avoid">
      <h2
        class="mb-3 border-b border-(--border-color) pb-1 text-sm font-bold tracking-wide text-(--text-muted) uppercase"
      >
        {{ t('order.detail.images') }}
      </h2>
      <div class="grid grid-cols-4 gap-4">
        <div v-for="file in order.files" :key="file.id" class="break-inside-avoid">
          <div
            class="aspect-square overflow-hidden rounded-sm border border-(--border-color) bg-(--bg-muted)"
          >
            <AppImage :src="file.url" :lazy="false" no-transition class="size-full" alt="" />
          </div>
        </div>
      </div>
    </div>

    <!-- 操作审计日志 (Table Mode) -->
    <div v-if="order.timeline && order.timeline.length > 0">
      <h2
        class="mb-3 border-b border-(--border-color) pb-1 text-sm font-bold tracking-wide text-(--text-muted) uppercase"
      >
        {{ t('order.detail.timeline') }}
      </h2>
      <OrderTimeline :timeline="order.timeline" mode="table" :max-items="999" />
    </div>
  </PrintTemplate>
</template>

<script setup>
import { computed } from 'vue';
import AppImage from '@/components/ui/AppImage.vue';
import PrintTemplate from '@/components/print/PrintTemplate.vue';
import { useI18n } from '@/composables/useI18n';
import { usePrintTemplate } from '@/composables/usePrintTemplate';
import { normalizePaymentSummary } from '@/composables/usePayments';
import { formatReadableLabel } from '@/utils/event-display';
import {
  formatTimelineTime as formatTime,
  formatCurrency,
  formatDateWithWeekday,
} from '@/utils/formatters';
import {
  buildOrderDetailDisplayData,
  isMultilineOrder,
  resolveOrderQuantity,
} from '@/utils/order-display';
import { formatOrderStatusLabel } from '@/utils/display-labels';
import OrderLineProcurementState from './OrderLineProcurementState.vue';
import OrderTimeline from './OrderTimeline.vue';

const props = defineProps({
  order: {
    type: Object,
    required: true,
  },
});

const { t } = useI18n();
const { getSettingsParsed } = usePrintTemplate();

const settings = computed(() => getSettingsParsed());
const accentColor = computed(() => settings.value.accentColor || '#111827');

const orderLines = computed(() => (Array.isArray(props.order.lines) ? props.order.lines : []));
const orderQuantity = computed(() => resolveOrderQuantity(props.order));
const multilineSummaryName = computed(() =>
  isMultilineOrder(props.order)
    ? t('order.detail.multilineSummary', { count: orderLines.value.length })
    : ''
);
const displayData = computed(() =>
  buildOrderDetailDisplayData(props.order, {
    multilineSummaryName: multilineSummaryName.value,
  })
);
const formattedDeadline = computed(() =>
  displayData.value.deadline ? formatDateWithWeekday(displayData.value.deadline) : '-'
);

const hasCustomerInfo = computed(() =>
  Boolean(props.order?.customer && String(props.order.customer.name || '').trim())
);
const salespersonDisplayName = computed(
  () => props.order?.salesperson?.name || props.order?.salespersonName || ''
);
const salespersonStoreName = computed(
  () => props.order?.storeNameSnapshot || props.order?.salesperson?.store || props.order?.store || ''
);
const hasSalespersonInfo = computed(() => Boolean(salespersonDisplayName.value));

const trackingNo = computed(
  () => String(props.order?.trackingNo || props.order?.currentData?.trackingNo || '').trim()
);
const carrier = computed(
  () => String(props.order?.carrier || props.order?.currentData?.carrier || '').trim()
);
const hasLogisticsInfo = computed(() => Boolean(trackingNo.value));
const logisticsSummaryText = computed(() => {
  const parts = [];
  if (carrier.value) parts.push(formatReadableLabel(carrier.value));
  if (trackingNo.value) parts.push(trackingNo.value);
  return parts.join(' · ');
});

const hasPaymentSummary = computed(() =>
  Boolean(props.order?.paymentSummary || (Array.isArray(props.order?.payments) && props.order.payments.length > 0))
);
const paymentSummary = computed(() =>
  normalizePaymentSummary(props.order?.paymentSummary, props.order?.payments || [])
);
</script>

<style scoped>
/* Print View 默认隐藏，仅在打印时显示 */
.print-view {
  display: none;
}

@media print {
  .print-view {
    display: block !important;
    width: 100%;
    color: black;
    font-family:
      ui-sans-serif,
      system-ui,
      -apple-system,
      BlinkMacSystemFont,
      'Segoe UI',
      Roboto,
      'Helvetica Neue',
      Arial,
      sans-serif;
  }

  .break-inside-avoid {
    break-inside: avoid;
  }
}
</style>
