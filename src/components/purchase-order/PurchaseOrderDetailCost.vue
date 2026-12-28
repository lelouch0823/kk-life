<template>
  <section
    data-testid="purchase-order-detail-cost"
    class="@container rounded-[1.5rem] border border-(--border-color)/65 bg-(--bg-card) p-5 shadow-none"
  >
    <div class="mb-3 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div class="min-w-0">
        <p class="text-xs font-semibold tracking-[0.16em] text-(--text-muted) uppercase">
          Cost Summary
        </p>
        <h3 class="text-sm font-semibold text-(--text-main)">
          {{ t('purchaseOrder.detail.costInfo') }}
        </h3>
      </div>
      <div class="flex flex-wrap items-center gap-2 sm:justify-end">
        <span
          class="rounded-full border border-(--border-color) px-2.5 py-1 text-xs font-medium text-(--text-secondary)"
        >
          {{ detail.currency || 'CNY' }}
        </span>
        <span
          class="rounded-full border border-(--border-color) px-2.5 py-1 text-xs font-medium text-(--text-secondary)"
        >
          {{
            detail.allocation_method === 'by_value'
              ? t('purchaseOrder.form.byValue')
              : t('purchaseOrder.form.byQuantity')
          }}
        </span>
        <AppButton
          variant="outline"
          size="sm"
          data-testid="purchase-order-open-cost-modal"
          :disabled="isCancelled"
          class="!h-8 !bg-(--bg-card)/85 text-(--text-main)"
          @click="$emit('open-cost-modal')"
        >
          <template #icon-left>
            <AppIcon name="pencil-square" class="size-3.5" />
          </template>
          {{ t('purchaseOrder.action.settle') }}
        </AppButton>
      </div>
    </div>
    <div class="grid grid-cols-2 gap-3">
      <div class="min-w-0 rounded-2xl bg-(--bg-muted)/55 p-3">
        <div class="text-xs text-(--text-secondary)">
          {{ t('purchaseOrder.form.estimatedShipping') }}
        </div>
        <div
          class="mt-1 font-mono text-sm font-semibold break-words text-(--text-main) tabular-nums @[22rem]:text-base"
        >
          {{ helpers.formatPurchaseCurrency(detail.estimated_shipping_cost, detail.currency) }}
        </div>
      </div>
      <div class="min-w-0 rounded-2xl bg-(--bg-muted)/55 p-3">
        <div class="text-xs text-(--text-secondary)">
          {{ t('purchaseOrder.form.estimatedTariff') }}
        </div>
        <div
          class="mt-1 font-mono text-sm font-semibold break-words text-(--text-main) tabular-nums @[22rem]:text-base"
        >
          {{ helpers.formatPurchaseCurrency(detail.estimated_tariff_cost, detail.currency) }}
        </div>
      </div>
      <div class="min-w-0 rounded-2xl bg-(--bg-muted)/40 p-3">
        <div class="text-xs text-(--text-secondary)">
          {{ t('purchaseOrder.table.actualShipping') }}
        </div>
        <div
          class="mt-1 font-mono text-sm font-semibold break-words text-(--text-main) tabular-nums @[22rem]:text-base"
        >
          {{ helpers.formatPurchaseCurrency(detail.actual_shipping_cost, detail.currency) }}
        </div>
      </div>
      <div class="min-w-0 rounded-2xl bg-(--bg-muted)/40 p-3">
        <div class="text-xs text-(--text-secondary)">
          {{ t('purchaseOrder.table.actualTariff') }}
        </div>
        <div
          class="mt-1 font-mono text-sm font-semibold break-words text-(--text-main) tabular-nums @[22rem]:text-base"
        >
          {{ helpers.formatPurchaseCurrency(detail.actual_tariff_cost, detail.currency) }}
        </div>
      </div>
    </div>
    <p class="mt-3 text-xs leading-5 text-(--text-secondary)">
      {{
        isCancelled
          ? t('purchaseOrder.ui.costEditDisabledCancelled', '已取消采购单不可编辑成本或备注信息。')
          : t('purchaseOrder.ui.costFallbackHint')
      }}
    </p>
  </section>
</template>

<script setup>
import { computed } from 'vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  detail: {
    type: Object,
    required: true,
  },
  t: {
    type: Function,
    required: true,
  },
  helpers: {
    type: Object,
    required: true,
  },
});

defineEmits(['open-cost-modal']);

const isCancelled = computed(() => props.detail?.status === 'cancelled');
</script>
