<template>
  <SurfaceSection class="flex h-full flex-col" body-class="flex flex-1 flex-col justify-between gap-4">
    <template #header>
      <div class="flex flex-wrap items-center gap-2">
        <AppIcon name="banknotes" class="size-4 shrink-0 text-primary" />
        <h3 class="text-sm font-semibold text-(--text-main)">
          {{
            isStoreScoped
              ? t('dashboard.storeReceivablesTitle', '本店应收账款与账龄')
              : t('dashboard.receivablesTitle', '应收账款与账龄')
          }}
        </h3>
        <StatusBadge
          v-if="highlights.hasDebt"
          :variant="highlights.overdue60Plus > 0 ? 'danger' : 'info'"
        >
          {{
            highlights.overdue60Plus > 0
              ? `60d+ ${formatCurrencyCompact(highlights.overdue60Plus)}`
              : t('dashboard.unpaidOrdersBadge', '{count} 笔待收', {
                  count: receivables?.orderCount || 0,
                })
          }}
        </StatusBadge>
        <StatusBadge v-else variant="success">
          {{ t('dashboard.settledBadge', '已结清') }}
        </StatusBadge>
      </div>
    </template>

    <template #actions>
      <AppButton
        variant="ghost"
        size="sm"
        :text="t('dashboard.openReceivables', '应收明细')"
        @click="$emit('navigate', '/admin/receivables')"
      >
        <template #icon-right>
          <AppIcon name="arrow-right" class="size-3.5" />
        </template>
      </AppButton>
    </template>

    <!-- 全部结清态：紧凑健康卡 -->
    <template v-if="!highlights.hasDebt">
      <div
        class="flex items-center gap-3.5 rounded-xl border border-(--border-success) bg-(--color-success-bg)/35 p-4"
      >
        <div
          class="flex size-10 shrink-0 items-center justify-center rounded-xl bg-(--color-success-bg) text-(--color-success-text)"
        >
          <AppIcon name="check-circle" class="size-5" />
        </div>
        <div class="min-w-0">
          <div class="text-sm font-semibold text-(--text-main)">
            {{ t('dashboard.allReceivablesSettled', '当前无未结清应收账款') }}
          </div>
          <p class="mt-0.5 text-xs text-(--text-secondary) tabular-nums">
            {{ t('dashboard.totalPaidLabel', '累计已回款') }}
            <strong class="font-mono text-(--text-main)">
              {{ formatCurrencyCompact(receivables?.totalPaid || 0) }}
            </strong>
            · {{ t('dashboard.zeroOverdueRisk', '账龄风险为 0') }}
          </p>
        </div>
      </div>

      <div class="grid grid-cols-2 gap-3 text-xs">
        <div class="rounded-xl border border-(--border-color) bg-(--bg-secondary) p-3">
          <div class="text-(--text-muted)">{{ t('dashboard.collectionRate', '回款达成率') }}</div>
          <div class="mt-1 font-mono text-lg font-bold text-(--color-success-text) tabular-nums">
            100%
          </div>
        </div>
        <div class="rounded-xl border border-(--border-color) bg-(--bg-secondary) p-3">
          <div class="text-(--text-muted)">{{ t('dashboard.overdueCustomers60', '60天+ 逾期客户') }}</div>
          <div class="mt-1 font-mono text-lg font-bold text-(--text-main) tabular-nums">0</div>
        </div>
      </div>
    </template>

    <!-- 有待收款态：4 段账龄卡 + Top 3 欠款客户 -->
    <template v-else>
      <div class="space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span class="text-(--text-secondary) tabular-nums">
            {{ t('dashboard.outstandingShort', '待收') }}
            <strong class="font-mono text-(--text-main)">
              {{ formatCurrencyCompact(receivables?.totalOutstanding || 0) }}
            </strong>
            · {{ t('dashboard.paidShortLabel', '已收') }}
            <strong class="font-mono text-(--color-success-text)">
              {{ formatCurrencyCompact(receivables?.totalPaid || 0) }}
            </strong>
          </span>
          <span class="font-mono text-(--text-muted) tabular-nums">
            {{ t('dashboard.collectionRateShort', '回款率 {rate}%', { rate: highlights.paidRate }) }}
          </span>
        </div>

        <div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <div
            v-for="bucket in highlights.buckets"
            :key="bucket.label"
            class="rounded-xl border border-(--border-color) bg-(--bg-secondary) p-2.5"
          >
            <div class="flex items-center justify-between gap-1 text-xs text-(--text-muted)">
              <span class="truncate">{{ getAgingLabel(bucket.label) }}</span>
              <span class="font-mono tabular-nums">{{ bucket.percent }}%</span>
            </div>
            <div class="mt-1 truncate font-mono text-sm font-semibold text-(--text-main) tabular-nums">
              {{ formatCurrencyCompact(bucket.outstanding) }}
            </div>
            <div class="mt-1.5 h-1.5 overflow-hidden rounded-full bg-(--bg-muted)">
              <div
                class="h-full rounded-full transition-all duration-300"
                :class="getBucketBarClass(bucket.label)"
                :style="{ width: `${bucket.percent}%` }"
              />
            </div>
          </div>
        </div>
      </div>

      <div
        v-if="topDebtors.length > 0"
        class="divide-y divide-(--border-color) overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-card)"
      >
        <div
          v-for="debtor in topDebtors"
          :key="debtor.customerId || debtor.customerName"
          role="button"
          tabindex="0"
          class="flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2 text-xs transition-colors hover:bg-(--bg-hover) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
          @click="$emit('navigate', '/admin/receivables')"
          @keydown.enter.prevent="$emit('navigate', '/admin/receivables')"
          @keydown.space.prevent="$emit('navigate', '/admin/receivables')"
        >
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="truncate font-semibold text-(--text-main)">{{ debtor.customerName }}</span>
            <span v-if="debtor.customerCompany" class="hidden truncate text-(--text-muted) sm:inline">
              · {{ debtor.customerCompany }}
            </span>
          </div>
          <div class="flex shrink-0 items-center gap-2 tabular-nums">
            <span class="text-(--text-muted)">
              {{ t('dashboard.ordersCountUnit', '{count} 单', { count: debtor.orderCount }) }}
            </span>
            <span class="font-mono font-semibold text-(--color-danger-text)">
              {{ formatCurrencyCompact(debtor.outstanding) }}
            </span>
          </div>
        </div>
      </div>
    </template>
  </SurfaceSection>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import SurfaceSection from '@/design-system/composed/SurfaceSection.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { formatCurrencyCompact } from '@/utils/formatters';
import { computeReceivablesHighlights } from '@/utils/dashboard-overview';

const props = defineProps({
  receivables: { type: Object, default: null },
  isStoreScoped: { type: Boolean, default: false },
});

defineEmits(['navigate']);

const { t } = useI18n();

const highlights = computed(() => computeReceivablesHighlights(props.receivables));
const topDebtors = computed(() => (props.receivables?.topDebtors || []).slice(0, 3));

const getAgingLabel = (label) => {
  const map = {
    '0-30': t('order.receivables.agingLabels.0-30', '0-30 天'),
    '31-60': t('order.receivables.agingLabels.31-60', '31-60 天'),
    '61-90': t('order.receivables.agingLabels.61-90', '61-90 天'),
    '90+': t('order.receivables.agingLabels.90+', '90 天+'),
  };
  return map[label] || label;
};

const getBucketBarClass = (label) => {
  const map = {
    '0-30': 'bg-info',
    '31-60': 'bg-(--color-chart-shipping)',
    '61-90': 'bg-warning',
    '90+': 'bg-danger',
  };
  return map[label] || 'bg-(--text-muted)';
};
</script>
