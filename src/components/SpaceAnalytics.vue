<template>
  <div class="space-y-6">
    <!-- Loading State with Skeleton -->
    <template v-if="loading">
      <div class="grid grid-cols-2 gap-4">
        <div class="rounded-xl border border-(--border-color) bg-(--bg-card) p-4">
          <div class="skeleton-shimmer mb-2 h-4 w-16 rounded"></div>
          <div class="skeleton-shimmer h-8 w-24 rounded"></div>
        </div>
        <div class="rounded-xl border border-(--border-color) bg-(--bg-card) p-4">
          <div class="skeleton-shimmer mb-2 h-4 w-16 rounded"></div>
          <div class="skeleton-shimmer h-8 w-24 rounded"></div>
        </div>
      </div>
      <div class="rounded-xl border border-(--border-color) bg-(--bg-card) p-4">
        <div class="skeleton-shimmer mb-4 h-4 w-32 rounded"></div>
        <div class="skeleton-shimmer h-64 rounded"></div>
      </div>
    </template>

    <!-- Error State（带重试入口） -->
    <div
      v-else-if="error"
      role="alert"
      class="rounded-2xl border border-(--border-danger) bg-(--color-danger-bg) p-4 text-center text-(--color-danger-text)"
    >
      <p>{{ error }}</p>
      <AppButton
        variant="secondary"
        size="sm"
        class="mt-3"
        :text="t('common.action.retry')"
        @click="() => fetchStats(selectedDays)"
      />
    </div>

    <!-- Content -->
    <template v-else>
      <!-- Key Metrics（统一收敛至 MetricTile） -->
      <div class="grid grid-cols-2 gap-4">
        <MetricTile
          :label="t('spaceAnalytics.totalViews')"
          :value="stats.total?.view_count || 0"
          icon="eye"
          tone="info"
          flat
        />
        <MetricTile
          :label="t('spaceAnalytics.totalDownloads')"
          :value="stats.total?.download_count || 0"
          icon="arrow-down-tray"
          tone="primary"
          flat
        />
      </div>

      <!-- Chart with Time Range Selector -->
      <div class="rounded-2xl border border-(--border-subtle) bg-(--bg-card) p-4 shadow-card">
        <div class="mb-4 flex items-center justify-between">
          <h3 class="text-sm font-medium text-(--text-main)">
            {{ t('spaceAnalytics.visitorTrend') }}
          </h3>
          <!-- Time Range Toggle -->
          <div class="flex rounded-lg border border-(--border-color) bg-(--bg-muted) p-0.5">
            <AppButton
              variant="ghost"
              size="xs"
              :aria-pressed="selectedDays === 7 ? 'true' : 'false'"
              :class="[
                'rounded-md text-xs font-medium transition-[color,background-color,box-shadow] duration-150',
                selectedDays === 7
                  ? 'bg-(--bg-card) text-(--color-primary-text) shadow-sm'
                  : 'text-(--text-secondary) hover:text-(--text-main)',
              ]"
              @click="changeDays(7)"
            >
              {{ t('spaceAnalytics.days7') }}
            </AppButton>
            <AppButton
              variant="ghost"
              size="xs"
              :aria-pressed="selectedDays === 30 ? 'true' : 'false'"
              :class="[
                'rounded-md text-xs font-medium transition-[color,background-color,box-shadow] duration-150',
                selectedDays === 30
                  ? 'bg-(--bg-card) text-(--color-primary-text) shadow-sm'
                  : 'text-(--text-secondary) hover:text-(--text-main)',
              ]"
              @click="changeDays(30)"
            >
              {{ t('spaceAnalytics.days30') }}
            </AppButton>
          </div>
        </div>

        <div class="relative h-64">
          <!-- Chart Loading Overlay -->
          <div
            v-if="chartLoading"
            class="absolute inset-0 z-10 flex items-center justify-center rounded-lg bg-(--bg-card)/80"
          >
            <AppIcon name="spinner" class="text-primary size-6 animate-spin" />
          </div>

          <!-- Chart or Empty State -->
          <Transition name="fade" mode="out-in">
            <Line
              v-if="chartData && hasVisits"
              :key="`${selectedDays}-${themeRevision}`"
              :data="chartData"
              :options="chartOptions"
            />
            <div v-else class="flex h-full flex-col items-center justify-center text-center">
              <!-- Empty State Icon -->
              <AppIcon
                name="chart-bar"
                stroke-width="1.5"
                class="mb-3 size-12 text-(--text-secondary) opacity-40"
              />
              <p class="text-sm text-(--text-secondary)">{{ t('spaceAnalytics.noVisits') }}</p>
              <p class="mt-1 text-xs text-(--text-muted)">{{ t('spaceAnalytics.noVisitsHint') }}</p>
            </div>
          </Transition>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup>
import { ref, onMounted, onUnmounted, computed, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { useChartTheme } from '@/composables/useChartTheme';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import MetricTile from '@/design-system/composed/MetricTile.vue';
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
  Filler,
} from 'chart.js';
import { Line } from 'vue-chartjs';
import { getCssVar, getChartBgColor } from '@/utils/formatters';
import { API } from '@/utils/constants';

ChartJS.register(
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
  Filler
);

const props = defineProps({
  spaceId: { type: String, required: true },
});

const { t } = useI18n();
const { authFetchJson } = useAuth();
const loading = ref(true);
const chartLoading = ref(false);
const error = ref('');
const stats = ref({});
const selectedDays = ref(7);
const themeRevision = ref(0);

// 接入全局图表主题联动，暗黑/亮色切换时即时重绘网格与刻度颜色
const chartThemeWatcher = useChartTheme(() => {
  themeRevision.value += 1;
});

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// 检查是否有任何访问数据
const hasVisits = computed(() => {
  if (!stats.value.trend) return false;
  return stats.value.trend.some((d) => d.count > 0);
});

const chartData = computed(() => {
  void themeRevision.value;
  if (!stats.value.trend) return null;

  return {
    labels: stats.value.trend.map((d) => d.date.slice(5)), // MM-DD
    datasets: [
      {
        label: t('spaceAnalytics.visits'),
        data: stats.value.trend.map((d) => d.count),
        fill: true,
        borderColor: getCssVar('--color-chart-1'),
        backgroundColor: getChartBgColor(1, 0.1),
        tension: 0.4,
        pointRadius: selectedDays.value === 30 ? 2 : 4,
        pointHoverRadius: 6,
      },
    ],
  };
});

const chartOptions = computed(() => {
  void themeRevision.value;
  const mutedText = getCssVar('--text-muted');
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: prefersReducedMotion()
      ? false
      : {
          duration: 400,
          easing: 'easeOutQuart',
        },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: getCssVar('--color-overlay-blur'),
        titleColor: getCssVar('--color-overlay-ink'),
        bodyColor: getCssVar('--color-overlay-ink'),
        padding: 12,
        cornerRadius: 8,
        titleFont: { size: 12 },
        bodyFont: { size: 14, weight: 'bold' },
      },
    },
    scales: {
      y: {
        beginAtZero: true,
        grid: { color: getCssVar('--color-chart-grid') },
        ticks: { stepSize: 1, color: mutedText },
      },
      x: {
        grid: { display: false },
        ticks: {
          maxTicksLimit: selectedDays.value === 30 ? 10 : 7,
          color: mutedText,
        },
      },
    },
  };
});

// 请求序号守卫：快速切换 7/30 天时旧响应不得覆盖新响应
let statsRequestId = 0;

const fetchStats = async (days = 7) => {
  const requestId = ++statsRequestId;
  try {
    const url = `${API.SPACE_STATS(props.spaceId)}?days=${days}`;
    const result = await authFetchJson(url);
    if (requestId !== statsRequestId) return;
    if (result.success) {
      stats.value = result.data;
      error.value = '';
    } else {
      error.value = result.message || t('spaceAnalytics.loadFailed');
    }
  } catch (_e) {
    if (requestId !== statsRequestId) return;
    error.value = t('spaceAnalytics.loadFailed');
  }
};

let chartRequestId = 0;

const changeDays = async (days) => {
  if (days === selectedDays.value) return;
  selectedDays.value = days;
  const requestId = ++chartRequestId;
  chartLoading.value = true;
  await fetchStats(days);
  // 仅当期间没有更新的切换时才收起图表 loading
  if (requestId === chartRequestId) {
    chartLoading.value = false;
  }
};

// Watch for spaceId changes (when switching spaces)
watch(
  () => props.spaceId,
  async (newId) => {
    if (newId) {
      loading.value = true;
      error.value = '';
      await fetchStats(selectedDays.value);
      loading.value = false;
    }
  }
);

onMounted(async () => {
  chartThemeWatcher.start();
  await fetchStats(selectedDays.value);
  loading.value = false;
});

onUnmounted(() => {
  chartThemeWatcher.stop();
});
</script>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .fade-enter-active,
  .fade-leave-active {
    transition: none;
  }
}
</style>
