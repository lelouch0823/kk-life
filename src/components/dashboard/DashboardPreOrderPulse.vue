<template>
  <SurfaceSection class="flex h-full flex-col" body-class="flex flex-1 flex-col p-0">
    <template #header>
      <div class="min-w-0">
        <div class="flex flex-wrap items-center gap-2">
          <AppIcon name="chart-bar" class="size-4 shrink-0 text-primary" />
          <h3 class="truncate text-sm font-semibold text-(--text-main)">
            {{
              isStoreScoped
                ? t('dashboard.storePreOrderTrend', '本店预订单趋势 (30天)')
                : t('dashboard.preOrderTrend', '预订单趋势 (30天)')
            }}
          </h3>
          <StatusBadge v-if="trendSummary.total > 0" variant="primary">
            {{ t('dashboard.periodTotalOrders', '周期 {count} 单', { count: trendSummary.total }) }}
          </StatusBadge>
        </div>
        <p class="mt-1 text-xs text-(--text-muted) tabular-nums">
          {{ t('dashboard.todayShort', '今日') }}
          <strong class="font-mono text-(--text-main)">{{ todayCount }}</strong>
          · {{ t('dashboard.weekShort', '本周') }}
          <strong class="font-mono text-(--text-main)">{{ weekCount }}</strong>
          <template v-if="slicedTrend.length > 0">
            · {{ t('dashboard.dailyAvg', '日均') }}
            <strong class="font-mono text-(--text-main)">{{ trendSummary.avg }}</strong>
            · {{ t('dashboard.peakLabel', '峰值') }}
            <strong class="font-mono text-(--text-main)">{{ trendSummary.peak }}</strong>
          </template>
        </p>
      </div>
    </template>

    <template #actions>
      <SegmentedControl
        v-if="salesTrend.length > 0"
        v-model="selectedRange"
        :options="rangeOptions"
        :aria-label="t('dashboard.trendRangeLabel', '趋势时间范围')"
        size="sm"
      />
    </template>

    <div class="flex flex-1 flex-col justify-center px-4 pt-4 pb-3 sm:px-5">
      <AppChart
        :config="chartConfig"
        :loading="loading"
        :empty="slicedTrend.length === 0"
        :empty-text="t('stats.noData', '暂无数据')"
        :aria-label="t('dashboard.preOrderTrend', '预订单趋势 (30天)')"
        height="220px"
      />
    </div>

    <div
      v-if="distributionSummary.total > 0"
      class="space-y-2.5 border-t border-(--border-color) bg-(--bg-secondary)/55 px-4 py-3 sm:px-5"
    >
      <div class="flex items-center justify-between gap-2 text-xs">
        <span class="font-medium text-(--text-secondary)">
          {{ t('dashboard.preOrderLifecycle', '预订单全生命周期分布') }}
        </span>
        <span class="font-mono text-(--text-muted) tabular-nums">
          {{ t('dashboard.unarchivedTotal', '未归档合计 {count} 单', { count: distributionSummary.total }) }}
        </span>
      </div>

      <div class="flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full bg-(--bg-muted)">
        <div
          v-for="seg in distributionSummary.segments"
          :key="seg.status"
          role="button"
          tabindex="0"
          :title="`${formatOrderStatusLabel(t, seg.status)}: ${seg.count}`"
          class="h-full cursor-pointer transition-opacity duration-200 first:rounded-l-full last:rounded-r-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          :class="[
            seg.barClass,
            highlightedStatus && highlightedStatus !== seg.status ? 'opacity-25' : 'opacity-100',
          ]"
          :style="{ width: `${Math.max(seg.percent, 2)}%` }"
          @click="toggleStatus(seg.status)"
          @keydown.enter.prevent="toggleStatus(seg.status)"
          @keydown.space.prevent="toggleStatus(seg.status)"
        />
      </div>

      <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
        <AppButton
          v-for="seg in distributionSummary.segments"
          :key="`legend-${seg.status}`"
          variant="ghost"
          size="sm"
          class="!h-auto !gap-1.5 !rounded-md !px-1.5 !py-0.5 !font-normal"
          :class="highlightedStatus === seg.status ? '!bg-(--bg-hover) !font-semibold' : ''"
          @click="toggleStatus(seg.status)"
        >
          <span class="size-2 shrink-0 rounded-full" :class="seg.barClass" />
          <span class="text-(--text-secondary)">{{ formatOrderStatusLabel(t, seg.status) }}</span>
          <span class="font-mono font-medium text-(--text-main) tabular-nums">{{ seg.count }}</span>
          <span class="font-mono text-(--text-muted) tabular-nums">({{ seg.percent }}%)</span>
        </AppButton>
      </div>
    </div>
  </SurfaceSection>
</template>

<script setup>
import { computed, ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { configureChartDefaults } from '@/composables/useStatsCharts';
import SurfaceSection from '@/design-system/composed/SurfaceSection.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import SegmentedControl from '@/components/ui/SegmentedControl.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppChart from '@/components/ui/AppChart.vue';
import {
  buildSalesTrendChartConfig,
  createLineChartGradient,
  getDashboardChartPalette,
} from '@/utils/dashboard-charts';
import {
  buildStatusDistributionSegments,
  sliceSalesTrendByRange,
  summarizeSalesTrend,
} from '@/utils/dashboard-overview';
import { formatOrderStatusLabel } from '@/utils/display-labels';

const props = defineProps({
  salesTrend: { type: Array, default: () => [] },
  statusDistribution: { type: Array, default: () => [] },
  todayCount: { type: Number, default: 0 },
  weekCount: { type: Number, default: 0 },
  isStoreScoped: { type: Boolean, default: false },
  loading: { type: Boolean, default: false },
});

const { t } = useI18n();
const selectedRange = ref('30d');
const highlightedStatus = ref(null);

const rangeOptions = [
  { value: '7d', label: '7D' },
  { value: '14d', label: '14D' },
  { value: '30d', label: '30D' },
];

const slicedTrend = computed(() => sliceSalesTrendByRange(props.salesTrend, selectedRange.value));
const trendSummary = computed(() => summarizeSalesTrend(slicedTrend.value));
const distributionSummary = computed(() =>
  buildStatusDistributionSegments(props.statusDistribution)
);

const getIsMobileChart = () => typeof window !== 'undefined' && window.innerWidth < 640;

const chartConfig = computed(() => {
  const series = slicedTrend.value;
  return () => {
    configureChartDefaults();
    const palette = getDashboardChartPalette();
    return buildSalesTrendChartConfig({
      data: series,
      t,
      palette,
      backgroundColor: (scriptableCtx) => {
        const chart = scriptableCtx?.chart;
        if (!chart?.ctx) return palette.primary;
        return createLineChartGradient(chart.ctx, palette.primary, chart.chartArea?.bottom || 220);
      },
      isMobile: getIsMobileChart(),
    });
  };
});

const toggleStatus = (status) => {
  highlightedStatus.value = highlightedStatus.value === status ? null : status;
};
</script>
