<template>
  <OverlayScaffold
    :model-value="show"
    size="6xl"
    layout="drawer"
    :eyebrow="'Detail Workspace'"
    :title="detail?.po_no || t('purchaseOrder.detail.title')"
    :closable="!statusUpdating"
    :close-on-backdrop="!statusUpdating"
    :show-close-button="false"
    body-class="!p-0"
    @update:model-value="handleModalVisibilityChange"
  >
    <template #headerActions>
      <AppButton
        :aria-label="t('common.close')"
        data-testid="purchase-order-detail-close"
        variant="ghost"
        size="sm"
        :disabled="statusUpdating"
        class="h-9 w-9 px-0"
        @click="handleCloseClick"
      >
        <AppIcon name="x-mark" class="size-5" />
      </AppButton>
    </template>

    <div data-testid="purchase-order-detail-shell" class="min-h-0 px-6 py-4">
      <StatePanel
        v-if="detailLoading"
        variant="plain"
        class="flex min-h-[20rem] items-center justify-center"
      >
        <div class="flex flex-col items-center gap-3 text-center">
          <div class="size-14 animate-pulse rounded-2xl bg-(--bg-muted)"></div>
          <div>
            <h3 class="text-sm font-semibold text-(--text-main)">
              {{ t('purchaseOrder.detail.loadingTitle') }}
            </h3>
            <p class="mt-1 text-sm text-(--text-secondary)">
              {{ t('purchaseOrder.detail.loadingBody') }}
            </p>
          </div>
        </div>
      </StatePanel>

      <StatePanel
        v-else-if="!detail"
        variant="plain"
        class="flex min-h-[20rem] items-center justify-center"
      >
        <div class="text-center">
          <p class="text-sm font-medium text-(--text-main)">
            {{ t('purchaseOrder.detail.loadFailedTitle') }}
          </p>
          <p
            data-testid="purchase-order-detail-error-message"
            class="mt-1 text-sm text-(--text-secondary)"
          >
            {{ detailError || t('purchaseOrder.detail.loadFailedHint') }}
          </p>
          <AppButton
            data-testid="purchase-order-detail-retry"
            class="mt-4"
            @click="$emit('retry-detail')"
          >
            {{ t('common.retry') }}
          </AppButton>
        </div>
      </StatePanel>

      <div v-else class="space-y-5">
        <PurchaseOrderDetailSummary
          :detail="detail"
          :status-config="statusConfig"
          :summary-cards="summaryCards"
          :t="t"
        />

        <ProcurementAdviceCard v-if="detail" :items="adviceItems" default-collapsed />

        <div class="grid gap-5 xl:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)]">
          <div class="space-y-5">
            <PurchaseOrderDetailProgress
              :detail="detail"
              :steps-list="stepsList"
              :status-config="statusConfig"
              :t="t"
              :helpers="helpers"
            />
            <PurchaseOrderDetailCost
              :detail="detail"
              :t="t"
              :helpers="helpers"
              @open-cost-modal="$emit('open-cost-modal')"
            />
          </div>

          <PurchaseOrderItemsPanel
            :detail="detail"
            :t="t"
            :helpers="helpers"
            :get-file-url="getFileUrl"
            :updating-item-ids="updatingItemIds"
            :on-update-item="onUpdateItem"
            @open-order-picker="$emit('open-order-picker', $event)"
            @open-product-picker="$emit('open-product-picker', $event)"
            @view-product-detail="$emit('view-product-detail', $event)"
            @update-item="$emit('update-item', $event.itemId, $event.field, $event.value)"
            @remove-item="$emit('remove-item', $event)"
          />
        </div>

        <PurchaseOrderReceiptsPanel
          :receipt-timeline="receiptTimeline"
          :receipt-receivable-count="receiptReceivableCount"
          :can-record-receipts="canRecordReceipts"
          :can-close-shortages="canCloseShortages"
          :t="t"
          :helpers="helpers"
          @open-receipt-modal="$emit('open-receipt-modal')"
          @open-shortage-modal="$emit('open-shortage-modal')"
          @open-reversal-modal="$emit('open-reversal-modal', $event)"
        />

        <StatePanel
          v-if="detail.remark"
          variant="plain"
          class="rounded-2xl border border-(--border-color)/70 bg-(--bg-card) p-4"
        >
          <h3 class="mb-2 text-sm font-semibold text-(--text-main)">
            {{ t('purchaseOrder.form.remark') }}
          </h3>
          <p class="text-sm break-words whitespace-pre-wrap text-(--text-secondary)">
            {{ detail.remark }}
          </p>
        </StatePanel>
      </div>
    </div>

    <template v-if="detail" #footer>
      <ActionBar data-testid="purchase-order-detail-footer">
        <template #leading>
          <div class="flex flex-wrap items-center gap-2">
            <AppButton
              v-if="nextStatuses.includes('cancelled')"
              variant="danger"
              :loading="statusUpdating"
              :disabled="statusUpdating"
              @click="$emit('status-update', 'cancelled')"
            >
              {{ t('purchaseOrder.action.cancelOrder') }}
            </AppButton>
            <span
              v-if="detail.status === 'draft' && (detail.items?.length || 0) === 0"
              data-testid="purchase-order-empty-draft-hint"
              class="text-xs text-(--text-secondary)"
            >
              {{ t('purchaseOrder.detail.emptyDraftCannotOrder', '请先添加采购明细后再变更为已下单') }}
            </span>
          </div>
        </template>
        <AppButton
          v-for="ns in nextStatuses.filter((s) => s !== 'cancelled')"
          :key="ns"
          :loading="statusUpdating"
          :disabled="statusUpdating"
          @click="$emit('status-update', ns)"
        >
          {{ t('purchaseOrder.action.updateTo') }}:
          {{ formatPurchaseOrderStatusLabel(ns, statusConfig) }}
        </AppButton>
      </ActionBar>
    </template>
  </OverlayScaffold>
</template>

<script setup>
import { computed } from 'vue';
import OverlayScaffold from '@/design-system/composed/OverlayScaffold.vue';
import ActionBar from '@/design-system/composed/ActionBar.vue';
import StatePanel from '@/design-system/composed/StatePanel.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import ProcurementAdviceCard from '@/components/purchase-order/ProcurementAdviceCard.vue';
import PurchaseOrderDetailSummary from '@/components/purchase-order/PurchaseOrderDetailSummary.vue';
import PurchaseOrderDetailProgress from '@/components/purchase-order/PurchaseOrderDetailProgress.vue';
import PurchaseOrderDetailCost from '@/components/purchase-order/PurchaseOrderDetailCost.vue';
import PurchaseOrderItemsPanel from '@/components/purchase-order/PurchaseOrderItemsPanel.vue';
import PurchaseOrderReceiptsPanel from '@/components/purchase-order/PurchaseOrderReceiptsPanel.vue';
import { formatPurchaseOrderStatusLabel } from '@/utils/display-labels';

const props = defineProps({
  show: {
    type: Boolean,
    default: false,
  },
  detailLoading: {
    type: Boolean,
    default: false,
  },
  detailError: {
    type: String,
    default: '',
  },
  detail: {
    type: Object,
    default: null,
  },
  statusConfig: {
    type: Object,
    default: () => ({}),
  },
  summaryCards: {
    type: Array,
    default: () => [],
  },
  nextStatuses: {
    type: Array,
    default: () => [],
  },
  statusUpdating: {
    type: Boolean,
    default: false,
  },
  updatingItemIds: {
    type: Object,
    default: () => ({}),
  },
  onUpdateItem: {
    type: Function,
    default: null,
  },
  stepsList: {
    type: Array,
    default: () => [],
  },
  receiptTimeline: {
    type: Array,
    default: () => [],
  },
  receiptReceivableCount: {
    type: Number,
    default: 0,
  },
  canRecordReceipts: {
    type: Boolean,
    default: false,
  },
  canCloseShortages: {
    type: Boolean,
    default: false,
  },
  t: {
    type: Function,
    required: true,
  },
  helpers: {
    type: Object,
    required: true,
  },
  getFileUrl: {
    type: Function,
    required: true,
  },
});

const emit = defineEmits([
  'close',
  'retry-detail',
  'status-update',
  'open-cost-modal',
  'open-order-picker',
  'open-product-picker',
  'view-product-detail',
  'update-item',
  'remove-item',
  'open-receipt-modal',
  'open-shortage-modal',
  'open-reversal-modal',
]);

const adviceItems = computed(() =>
  (Array.isArray(props.detail?.items) ? props.detail.items : [])
    .map((item) => ({
      productId: item.product_id || item.productId || null,
      variantId: item.variant_id || item.variantId || null,
      name: item.snapshot_name || item.product_name || item.name || '',
      sku: item.snapshot_sku || item.sku || item.product_sku || '',
    }))
    .filter((item) => item.productId || item.variantId)
);

const handleCloseClick = () => {
  if (props.statusUpdating) return;
  emit('close');
};

const handleModalVisibilityChange = (nextVisible) => {
  if (!nextVisible && !props.statusUpdating) {
    emit('close');
  }
};
</script>
