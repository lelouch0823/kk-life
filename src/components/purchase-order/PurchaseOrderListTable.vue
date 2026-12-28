<template>
  <AppTable
    :columns="columns"
    :data="list"
    :loading="loading"
    :aria-label="t('purchaseOrder.ui.tableTitle')"
    table-min-width="960px"
    :empty-text="emptyText"
    :virtual="list.length > 50"
    no-border
    clickable
    @row-click="$emit('row-click', $event)"
  >
    <template #toolbar>
      <div
        class="mb-3 flex flex-col gap-3 border-b border-(--border-color)/35 px-1 pb-3 lg:flex-row lg:items-center lg:justify-between"
      >
        <div>
          <h3 class="text-sm font-semibold text-(--text-main)">
            {{ t('purchaseOrder.ui.tableTitle') }}
          </h3>
          <p class="mt-1 text-xs text-(--text-secondary)">
            {{ t('purchaseOrder.ui.tableHint') }}
          </p>
        </div>
        <div class="flex flex-col gap-2 sm:flex-row sm:items-center lg:justify-end">
          <div class="w-full sm:w-64">
            <SearchInput
              :model-value="searchQuery"
              data-testid="purchase-order-list-search"
              :placeholder="t('purchaseOrder.filter.searchPlaceholder', '搜索采购单号或备注...')"
              :debounce="250"
              @update:model-value="$emit('update:search-query', $event)"
              @search="$emit('search', $event)"
            />
          </div>
          <div class="text-xs text-(--text-secondary) lg:text-right">
            {{ t('purchaseOrder.ui.liveHint') }}
          </div>
        </div>
      </div>
    </template>

    <template #cell-po_no="{ row: po }">
      <code
        data-testid="purchase-order-po-chip"
        class="inline-flex items-center rounded-full border border-(--border-color)/70 bg-(--bg-muted) px-2.5 py-1 font-mono text-xs font-semibold tracking-[0.04em] whitespace-nowrap text-(--text-main)"
      >
        {{ po.po_no }}
      </code>
    </template>

    <template #cell-status="{ row: po }">
      <div class="flex flex-col items-start gap-1.5">
        <StatusBadge
          v-if="po.status"
          data-testid="purchase-order-status-badge"
          :variant="getListStatusVariant(po.status)"
          class="ring-1 ring-(--border-color)/40"
        >
          {{ formatPurchaseOrderStatusLabel(po.status, statusConfig) }}
        </StatusBadge>
        <template v-if="po.display_status || po.ordered_qty || po.received_qty || po.cancelled_qty">
          <StatusBadge
            data-testid="purchase-order-progress-badge"
            :variant="getProgressStatusVariant(po.display_status)"
            class="text-xs"
          >
            {{ getProgressStatusLabel(po.display_status) }}
          </StatusBadge>
          <span
            data-testid="purchase-order-progress-summary"
            class="text-xs text-(--text-secondary)"
          >
            {{ buildReceiptProgressSummary(po) }}
          </span>
        </template>
      </div>
    </template>

    <template #cell-item_count="{ row: po }">
      <span class="font-medium text-(--text-main)">{{ po.item_count || 0 }}</span>
    </template>

    <template #cell-total_goods_cost="{ row: po }">
      <span
        data-testid="purchase-order-total-cost"
        class="inline-flex min-w-[7.5rem] justify-end font-mono text-sm font-semibold text-(--text-main) tabular-nums"
      >
        {{ formatPurchaseCurrency(po.total_goods_cost, po.currency) }}
      </span>
    </template>

    <template #cell-remark="{ row: po }">
      <span
        class="inline-block max-w-[150px] truncate align-bottom text-(--text-secondary)"
        :title="po.remark"
        >{{ po.remark || '-' }}</span
      >
    </template>

    <template #cell-created_at="{ row: po }">
      <span class="text-(--text-secondary)">{{ formatDate(po.created_at) }}</span>
    </template>
  </AppTable>
</template>

<script setup>
import AppTable from '@/components/ui/AppTable.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import { useI18n } from '@/composables/useI18n';
import { formatPurchaseOrderStatusLabel } from '@/utils/display-labels';

defineProps({
  columns: {
    type: Array,
    default: () => [],
  },
  list: {
    type: Array,
    default: () => [],
  },
  loading: {
    type: Boolean,
    default: false,
  },
  emptyText: {
    type: String,
    default: '',
  },
  searchQuery: {
    type: String,
    default: '',
  },
  statusConfig: {
    type: Object,
    default: () => ({}),
  },
  formatDate: {
    type: Function,
    required: true,
  },
  formatPurchaseCurrency: {
    type: Function,
    required: true,
  },
  buildReceiptProgressSummary: {
    type: Function,
    required: true,
  },
  getProgressStatusLabel: {
    type: Function,
    required: true,
  },
  getProgressStatusVariant: {
    type: Function,
    required: true,
  },
  getListStatusVariant: {
    type: Function,
    required: true,
  },
});

defineEmits(['row-click', 'update:search-query', 'search']);

const { t } = useI18n();
</script>
