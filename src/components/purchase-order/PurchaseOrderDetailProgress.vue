<template>
  <section
    data-testid="purchase-order-detail-progress"
    class="@container rounded-[1.5rem] border border-(--border-color)/65 bg-(--bg-card) p-5 shadow-none"
  >
    <div class="space-y-5">
      <div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p class="text-xs font-semibold tracking-[0.16em] text-(--text-muted) uppercase">
            Fulfillment
          </p>
          <h3 class="mt-1 text-sm font-semibold text-(--text-main)">
            {{ t('purchaseOrder.detail.title', '采购单详情') }}
          </h3>
        </div>
        <div class="flex flex-col items-end gap-1.5">
          <span
            class="rounded-full bg-(--bg-muted) px-2.5 py-1 text-xs font-medium text-(--text-secondary)"
          >
            {{ formatPurchaseOrderStatusLabel(detail.status, statusConfig) }}
          </span>
          <template
            v-if="
              detail.display_status ||
              detail.ordered_qty ||
              detail.received_qty ||
              detail.cancelled_qty
            "
          >
            <StatusBadge
              data-testid="purchase-order-detail-progress-badge"
              :variant="helpers.getProgressStatusVariant(detail.display_status)"
              class="text-xs"
            >
              {{ helpers.getProgressStatusLabel(detail.display_status) }}
            </StatusBadge>
            <span
              data-testid="purchase-order-detail-progress-summary"
              class="text-right text-xs text-(--text-secondary)"
            >
              {{ helpers.buildReceiptProgressSummary(detail) }}
            </span>
          </template>
        </div>
      </div>

      <div class="relative">
        <div
          class="absolute top-3.5 h-0.5 -translate-y-1/2 bg-(--border-color)"
          :style="{ left: trackInset, right: trackInset }"
        >
          <div
            class="bg-primary h-full transition-all duration-500"
            :style="{ width: helpers.getStepperProgress(stepsList, detail.status) }"
          ></div>
        </div>

        <div
          class="relative grid gap-1"
          :style="{ gridTemplateColumns: `repeat(${stepsList.length}, minmax(0, 1fr))` }"
        >
          <div
            v-for="step in stepsList"
            :key="step.value"
            class="relative z-10 flex min-w-0 flex-col items-center gap-2"
          >
            <div
              class="flex size-7 shrink-0 items-center justify-center rounded-full border-2 transition-colors duration-300"
              :class="helpers.getStepIconClasses(stepsList, detail.status, step.value)"
            >
              <AppIcon
                v-if="helpers.isStepCompleted(stepsList, detail.status, step.value)"
                name="check"
                class="size-3.5 text-(--text-inverse)"
                stroke-width="3"
              />
              <div
                v-else-if="detail.status === step.value"
                class="bg-primary size-2 rounded-full"
              ></div>
            </div>
            <span
              class="w-full text-center text-[10px] leading-tight font-medium break-words whitespace-normal @sm:text-xs"
              :class="
                detail.status === step.value
                  ? 'text-(--text-main)'
                  : helpers.isStepCompleted(stepsList, detail.status, step.value)
                    ? 'text-(--text-main)'
                    : 'text-(--text-muted)'
              "
            >
              {{ step.label }}
            </span>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup>
import { computed } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import { formatPurchaseOrderStatusLabel } from '@/utils/display-labels';

const props = defineProps({
  detail: {
    type: Object,
    required: true,
  },
  stepsList: {
    type: Array,
    default: () => [],
  },
  statusConfig: {
    type: Object,
    default: () => ({}),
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

const trackInset = computed(() => {
  const count = Array.isArray(props.stepsList) ? props.stepsList.length : 0;
  if (count <= 1) return '0%';
  return `${100 / (count * 2)}%`;
});
</script>
