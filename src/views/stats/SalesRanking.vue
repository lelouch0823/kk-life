<template>
  <div class="min-w-0 space-y-6">
    <!-- 排行榜表格 -->
    <SurfaceSection :title="t('stats.salesRanking')">
      <template #actions>
        <div class="flex max-w-full flex-wrap items-center gap-2">
          <!-- 时间范围选择 -->
          <div
            class="flex max-w-full overflow-x-auto rounded-lg border border-(--border-color) bg-(--bg-muted)/40 p-0.5"
          >
            <AppButton
              v-for="opt in timeRangeOptions"
              :key="String(opt.value)"
              variant="ghost"
              size="sm"
              class="rounded-md !px-2.5 sm:!px-3"
              :class="
                timeRange === opt.value
                  ? 'bg-(--bg-card) text-(--text-main) shadow-sm'
                  : 'text-(--text-secondary)'
              "
              @click="selectTimeRange(opt.value)"
            >
              {{ opt.label }}
            </AppButton>
          </div>
          <!-- 排序选择 -->
          <div
            class="flex max-w-full overflow-x-auto rounded-lg border border-(--border-color) bg-(--bg-muted)/40 p-0.5"
          >
            <AppButton
              v-for="opt in sortOptions"
              :key="opt.value"
              variant="ghost"
              size="sm"
              class="rounded-md !px-2.5 sm:!px-3"
              :class="
                sortBy === opt.value
                  ? 'bg-(--bg-card) text-(--text-main) shadow-sm'
                  : 'text-(--text-secondary)'
              "
              @click="selectSort(opt.value)"
            >
              {{ opt.label }}
            </AppButton>
          </div>
        </div>
      </template>

      <template #default>
        <!-- 加载状态 -->
        <div v-if="loading" class="space-y-3 p-2">
          <Skeleton v-for="i in 5" :key="i" template="table-row" />
        </div>

        <!-- 加载失败 -->
        <div v-else-if="loadError" class="p-2">
          <EmptyState
            icon="exclamation-triangle"
            :title="t('common.error.network_error')"
            :description="loadError"
          >
            <template #action>
              <AppButton variant="secondary" :text="t('common.action.retry')" @click="loadRanking" />
            </template>
          </EmptyState>
        </div>

        <!-- 无数据 -->
        <div
          v-else-if="ranking.length === 0"
          class="flex h-40 items-center justify-center text-(--text-muted)"
        >
          {{ t('stats.noRankingData') }}
        </div>

        <!-- 排行表格 -->
        <div v-else class="overflow-x-auto">
          <table class="w-full text-left text-sm">
            <thead class="border-b border-(--border-color)/70 text-(--text-secondary)">
              <tr>
                <th class="px-4 py-3 font-semibold whitespace-nowrap" style="width: 60px">
                  {{ t('stats.rank') }}
                </th>
                <th class="px-4 py-3 font-semibold whitespace-nowrap">
                  {{ t('stats.salespersonName') }}
                </th>
                <th class="px-4 py-3 text-right font-semibold whitespace-nowrap">
                  {{ t('stats.rankedOrders') }}
                </th>
                <th class="px-4 py-3 text-right font-semibold whitespace-nowrap">
                  {{ t('stats.avgMonthly') }}
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-(--border-color)/35">
              <tr
                v-for="item in ranking"
                :key="item.id"
                class="transition-colors hover:bg-(--bg-muted)/30"
                :class="{ 'bg-(--bg-muted)/20': item.rank <= 3 }"
              >
                <!-- 排名 -->
                <td class="px-4 py-3">
                  <div
                    v-if="item.rank <= 3"
                    class="inline-flex size-7 items-center justify-center rounded-full text-xs font-bold"
                    :class="medalClass(item.rank)"
                  >
                    {{ item.rank }}
                  </div>
                  <span
                    v-else
                    class="inline-flex size-7 items-center justify-center text-(--text-muted)"
                  >
                    {{ item.rank }}
                  </span>
                </td>
                <!-- 销售员 -->
                <td class="px-4 py-3">
                  <div class="flex items-center gap-3">
                    <div
                      class="flex size-8 items-center justify-center rounded-full bg-(--bg-muted) text-xs font-medium text-(--text-secondary)"
                    >
                      {{ item.name?.charAt(0) || '?' }}
                    </div>
                    <div>
                      <div class="font-medium text-(--text-main)">{{ item.name }}</div>
                      <div v-if="item.store" class="text-xs text-(--text-muted)">
                        {{ item.store }}
                      </div>
                    </div>
                  </div>
                </td>
                <!-- 订单数 -->
                <td class="px-4 py-3 text-right font-mono tabular-nums text-(--text-main)">
                  {{ item.orderCount }}
                </td>
                <!-- 月均 -->
                <td class="px-4 py-3 text-right font-mono tabular-nums text-(--text-secondary)">
                  {{ item.avgMonthly }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </SurfaceSection>

    <!-- 业绩柱状图（托管至统一 AppChart，自带销毁/try-catch/主题联动） -->
    <StatsChartWrapper v-if="ranking.length > 0" :title="t('stats.salesRanking')">
      <template #actions>
        <StatusBadge variant="neutral" outline>
          {{ ranking.length }} {{ t('stats.salesperson') }}
        </StatusBadge>
      </template>
      <AppChart
        :config="rankingChartConfig"
        :empty="ranking.length === 0"
        :empty-text="t('stats.noRankingData')"
        :aria-label="t('stats.salesRanking')"
        height="100%"
      />
    </StatsChartWrapper>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { API } from '@/utils/constants';
import { extractErrorMessage } from '@/utils/api-helpers';
import { withAlpha, getDashboardChartPalette } from '@/utils/dashboard-charts';
import SurfaceSection from '@/design-system/composed/SurfaceSection.vue';
import StatsChartWrapper from './StatsChartWrapper.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppChart from '@/components/ui/AppChart.vue';

interface RankingItem {
  id: string;
  rank: number;
  name?: string;
  store?: string;
  orderCount: number;
  avgMonthly: number;
}

const { t } = useI18n();
const { authFetch } = useAuth();

const ranking = ref<RankingItem[]>([]);
const loading = ref(false);
const loadError = ref('');
const timeRange = ref<number | null>(null); // null = all time
const sortBy = ref<'order_count' | 'avg_monthly'>('order_count');

let rankingRequestId = 0;

// computed：切换语言时按钮文案需要跟随更新
const timeRangeOptions = computed(() => [
  { value: 7 as number | null, label: t('stats.last7Days') },
  { value: 30 as number | null, label: t('stats.last30Days') },
  { value: 90 as number | null, label: t('stats.last90Days') },
  { value: null as number | null, label: t('stats.allTime') },
]);

const sortOptions = computed(() => [
  { value: 'order_count' as const, label: t('stats.sortByOrderCount') },
  { value: 'avg_monthly' as const, label: t('stats.sortByAvgMonthly') },
]);

// 金/银/铜三档视觉区分
const medalClass = (rank: number) => {
  if (rank === 1)
    return 'bg-(--color-warning-bg) text-(--color-warning-text) ring-1 ring-warning/30';
  if (rank === 2) return 'bg-(--bg-muted) text-(--text-secondary) ring-1 ring-(--border-color)';
  if (rank === 3)
    return 'bg-(--color-danger-bg) text-(--color-danger-text) ring-1 ring-danger/30';
  return '';
};

const loadRanking = async () => {
  const reqId = ++rankingRequestId;
  loading.value = true;
  loadError.value = '';
  try {
    const params = new URLSearchParams();
    if (timeRange.value) params.set('days', String(timeRange.value));
    if (sortBy.value) params.set('sort', sortBy.value);
    params.set('limit', '20');

    const url = `${API.SALESPERSON_RANKING}?${params.toString()}`;
    const response = await authFetch(url);
    const json = await response.json();
    if (reqId !== rankingRequestId) return;
    ranking.value = Array.isArray(json?.data) ? json.data : [];
  } catch (err) {
    if (reqId !== rankingRequestId) return;
    console.error('Failed to load ranking:', err);
    ranking.value = [];
    // 失败不能伪装成"无数据"：给出真实错误原因与重试入口
    loadError.value = extractErrorMessage(err, t('common.loadFailed', '加载失败'));
  } finally {
    if (reqId === rankingRequestId) {
      loading.value = false;
    }
  }
};

const selectTimeRange = (value: number | null) => {
  timeRange.value = value;
  void loadRanking();
};

const selectSort = (value: 'order_count' | 'avg_monthly') => {
  sortBy.value = value;
  void loadRanking();
};

const rankingChartConfig = computed(() => {
  const data = ranking.value.slice(0, 10);
  const currentSort = sortBy.value;
  return () => {
    const palette = getDashboardChartPalette();
    const barColors = [
      withAlpha(palette.warning, 0.85), // gold
      withAlpha(palette.textSecondary, 0.6), // silver
      withAlpha(palette.danger, 0.6), // bronze
      withAlpha(palette.primary, 0.65),
      withAlpha(palette.info, 0.65),
      withAlpha(palette.success, 0.65),
      withAlpha(palette.primary, 0.5),
      withAlpha(palette.info, 0.5),
      withAlpha(palette.success, 0.5),
      withAlpha(palette.warning, 0.5),
    ];

    return {
      type: 'bar',
      data: {
        labels: data.map((item) => {
          const name = item.name || '';
          return name.length > 8 ? name.slice(0, 8) + '...' : name;
        }),
        datasets: [
          {
            label: currentSort === 'avg_monthly' ? t('stats.avgMonthly') : t('stats.rankedOrders'),
            data: data.map((item) =>
              currentSort === 'avg_monthly' ? item.avgMonthly : item.orderCount
            ),
            backgroundColor: data.map((_, i) => barColors[i] || barColors[barColors.length - 1]),
            borderWidth: 0,
            borderRadius: 4,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        indexAxis: 'y',
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: withAlpha(palette.bgElevated, 0.92, '255, 255, 255'),
            titleColor: palette.textMain,
            bodyColor: palette.textSecondary,
            borderColor: palette.border,
            borderWidth: 1,
            callbacks: {
              label: (context: { parsed?: { x?: number } }) => {
                const value = context.parsed?.x ?? 0;
                return currentSort === 'avg_monthly'
                  ? `${value} ${t('stats.avgMonthly')}`
                  : `${value} ${t('stats.rankedOrders')}`;
              },
            },
          },
        },
        scales: {
          x: {
            border: { display: false },
            grid: { color: withAlpha(palette.border, 0.3) },
            beginAtZero: true,
            ticks: { color: palette.textSecondary, font: { size: 11 } },
          },
          y: {
            grid: { display: false },
            ticks: { color: palette.textSecondary, font: { size: 11 } },
          },
        },
      },
    };
  };
});

onMounted(() => {
  void loadRanking();
});

defineExpose({
  reload: loadRanking,
});
</script>
