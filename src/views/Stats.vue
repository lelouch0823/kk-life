<template>
  <div class="text-(--text-main)">
    <DashboardShell :title="t('stats.statusOverview')" :description="t('stats.subtitle')">
      <template #actions>
        <AppButton
          variant="outline"
          :loading="loading"
          :text="t('common.refresh')"
          @click="loadStats"
        >
          <template #icon-left>
            <AppIcon name="arrow-path" class="size-4" />
          </template>
        </AppButton>
      </template>

      <template #main>
        <div v-if="loading && !stats" class="grid grid-cols-1 gap-6 md:grid-cols-3">
          <Skeleton v-for="i in 3" :key="i" template="stat-card" />
          <Skeleton class="h-[400px] lg:col-span-2" />
          <Skeleton class="h-[400px]" />
        </div>

        <div
          v-else-if="errorCode === ErrorCode.FORBIDDEN"
          class="flex h-96 flex-col items-center justify-center"
        >
          <PermissionDeniedState
            :title="t('stats.permissionDenied')"
            :description="error || t('stats.permissionDeniedDesc')"
            required-permission="stats:read"
            @retry="loadStats"
          />
        </div>

        <div
          v-else-if="error"
          class="flex h-96 flex-col items-center justify-center gap-4 text-center"
        >
          <div
            class="bg-danger/10 text-danger ring-danger/20 flex size-20 items-center justify-center rounded-full ring-1"
          >
            <AppIcon name="exclamation-triangle" class="size-10" />
          </div>
          <h3 class="text-xl font-semibold text-(--text-main)">{{ t('stats.loadFailed') }}</h3>
          <p class="max-w-md text-(--text-secondary)">{{ error }}</p>
          <AppButton variant="primary" class="mt-2" :text="t('stats.retry')" @click="loadStats" />
        </div>

        <div v-else-if="stats && isStoreScoped" class="grid gap-6">
          <StatGroup :columns="4">
            <MetricTile
              :label="t('dashboard.todayOrders')"
              :value="formatNumber(stats.orders?.today)"
              icon="clock"
              tone="info"
              flat
            />
            <MetricTile
              :label="t('dashboard.weekOrders')"
              :value="formatNumber(stats.orders?.week)"
              icon="chart-bar"
              tone="success"
              flat
            />
            <MetricTile
              :label="t('order.dashboard.monthOrders', '本月订单')"
              :value="formatNumber(stats.orders?.month)"
              icon="clipboard-document-list"
              tone="primary"
              flat
            />
            <MetricTile
              :label="t('dashboard.pendingOrders')"
              :value="formatNumber(stats.orders?.statusDistribution?.pending)"
              icon="exclamation-circle"
              tone="warning"
              flat
            />
          </StatGroup>

          <SurfaceSection
            :title="t('dashboard.orderStatusDistribution', '订单状态分布')"
            body-class="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6"
          >
            <MetricTile
              v-for="item in scopedStatusCards"
              :key="item.status"
              :label="item.label"
              :value="formatNumber(item.count)"
              :icon="item.icon"
              :tone="item.tone"
              flat
            />
          </SurfaceSection>

          <SurfaceSection :title="t('order.dashboard.orderTrend', '订单趋势')">
            <div class="h-72">
              <canvas :ref="setSalesTrendChartRef" />
            </div>
          </SurfaceSection>

          <SalesRanking />
        </div>

        <div v-else-if="stats" class="grid min-w-0 gap-6">
          <StatsMetricSections
            :stats="stats"
            :set-profit-trend-ref="setProfitTrendChartRef"
            :set-profit-by-product-ref="setProfitByProductChartRef"
          />

          <StatsTrafficSection
            :set-trend-ref="setTrendChartRef"
            :set-type-ref="setTypeChartRef"
          />

          <StatsSalesSection
            :stats="stats"
            :set-sales-trend-ref="setSalesTrendChartRef"
            :set-top-products-ref="setTopProductsChartRef"
            :set-salesperson-ref="setSalespersonChartRef"
          />

          <div class="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-2">
            <SurfaceSection :title="t('stats.topSpaces')" body-class="space-y-4">
              <template v-if="stats.traffic?.topSpaces?.length > 0">
                <div
                  v-for="(space, index) in stats.traffic?.topSpaces"
                  :key="space.id"
                  class="group flex items-center justify-between rounded-2xl border border-(--border-color) bg-(--bg-muted)/40 p-4 transition-colors hover:border-(--border-hover) hover:bg-(--bg-hover)"
                >
                  <div class="flex min-w-0 items-center gap-4">
                    <StatusBadge :variant="index === 0 ? 'warning' : 'neutral'">
                      {{ index + 1 }}
                    </StatusBadge>
                    <div class="min-w-0">
                      <div class="truncate font-medium text-(--text-main)">{{ space.name }}</div>
                      <div class="mt-1 text-xs text-(--text-muted)">
                        ID: {{ space.id.slice(0, 8) }}
                      </div>
                    </div>
                  </div>
                  <div class="text-right">
                    <div class="font-mono text-xl font-bold text-(--text-main)">
                      {{ formatNumber(space.views) }}
                    </div>
                    <div class="text-xs tracking-wider text-(--text-muted) uppercase">
                      {{ t('stats.views') }}
                    </div>
                  </div>
                </div>
              </template>
              <div v-else class="flex h-40 items-center justify-center text-(--text-muted)">
                {{ t('stats.noData') }}
              </div>
            </SurfaceSection>

            <SurfaceSection
              :title="t('stats.statusOverview')"
              body-class="grid grid-cols-2 gap-3 sm:gap-4"
            >
              <MetricTile
                :label="t('stats.normal')"
                :value="formatNumber(stats.health?.status?.normal)"
                icon="check-circle"
                tone="success"
                flat
              />
              <MetricTile
                :label="t('stats.blocked')"
                :value="formatNumber(stats.health?.status?.blocked)"
                icon="no-symbol"
                tone="danger"
                flat
              />
              <MetricTile
                :label="t('stats.whitelisted')"
                :value="formatNumber(stats.health?.status?.whitelisted)"
                icon="shield-check"
                tone="info"
                flat
              />
              <MetricTile
                :label="t('stats.liked')"
                :value="formatNumber(stats.health?.status?.liked)"
                icon="heart"
                tone="warning"
                flat
              />
            </SurfaceSection>
          </div>

          <SurfaceSection :title="t('stats.largeFiles')" body-class="p-0">
            <div v-if="stats.storage?.largeFiles?.length > 0" class="p-4 sm:p-5">
              <AppTable :columns="largeFilesColumns" :data="stats.storage?.largeFiles">
                <template #cell-name="{ row, index }">
                  <div class="flex items-center gap-2">
                    <span class="line-clamp-1 max-w-[200px] md:max-w-md">{{ row.name }}</span>
                    <StatusBadge v-if="index < 3" variant="danger">{{ t('stats.hotBadge') }}</StatusBadge>
                  </div>
                </template>
                <template #cell-type="{ row }">
                  <span
                    class="inline-flex items-center rounded-md bg-(--bg-muted) px-2 py-1 text-xs font-medium text-(--text-secondary) ring-1 ring-(--border-color) ring-inset"
                  >
                    {{ formatFileTypeLabel(row.type) }}
                  </span>
                </template>
                <template #cell-index="{ index }">
                  <span class="text-(--text-secondary)">{{ index + 1 }}</span>
                </template>
                <template #cell-size="{ row }">
                  <span class="text-warning font-mono">{{ formatSize(row.size) }}</span>
                </template>
              </AppTable>
            </div>
            <div v-else class="flex h-32 items-center justify-center p-6 text-(--text-muted)">
              {{ t('stats.noData') }}
            </div>
          </SurfaceSection>
        </div>
      </template>
    </DashboardShell>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onActivated, onDeactivated, nextTick, onUnmounted } from 'vue';
import { useChartTheme } from '@/composables/useChartTheme';
import { useToast } from '@/composables/useToast';
import { useAuth } from '@/composables/useAuth';
import { useI18n } from '@/composables/useI18n';
import { formatSize } from '@/utils/formatters';
import { API } from '@/utils/constants';
import 'chartjs-adapter-date-fns';
import AppTable from '@/components/ui/AppTable.vue';
import AppButton from '@/components/ui/AppButton.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import MetricTile from '@/design-system/composed/MetricTile.vue';
import StatGroup from '@/design-system/composed/StatGroup.vue';
import SurfaceSection from '@/design-system/composed/SurfaceSection.vue';
import DashboardShell from '@/design-system/patterns/DashboardShell.vue';
import StatsMetricSections from '@/views/stats/StatsMetricSections.vue';
import StatsTrafficSection from '@/views/stats/StatsTrafficSection.vue';
import StatsSalesSection from '@/views/stats/StatsSalesSection.vue';
import SalesRanking from '@/views/stats/SalesRanking.vue';
import { ErrorCode, isAuthError } from '@/utils/error-codes';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { formatFileTypeLabel } from '@/utils/display-labels';
import {
  configureChartDefaults,
  formatNumber,
  createAllCharts,
} from '@/composables/useStatsCharts';

configureChartDefaults();

const { addToast } = useToast();
const { authFetch } = useAuth();
const { t } = useI18n();

// --- State ---
const loading = ref(true);
const error = ref('');
const errorCode = ref(null);
const stats = ref(null);

// Chart canvas refs
const trendChartRef = ref(null);
const typeChartRef = ref(null);
const salesTrendChartRef = ref(null);
const topProductsChartRef = ref(null);
const salespersonChartRef = ref(null);
const profitTrendChartRef = ref(null);
const profitByProductChartRef = ref(null);

// Canvas ref setter 函数——Vue 3 会自动解包作为 prop 传递的 Ref 对象，
// 导致子组件模板中看到的是 null 而非 Ref。传递函数可避免此问题。
const setTrendChartRef = (el) => { trendChartRef.value = el; };
const setTypeChartRef = (el) => { typeChartRef.value = el; };
const setSalesTrendChartRef = (el) => { salesTrendChartRef.value = el; };
const setTopProductsChartRef = (el) => { topProductsChartRef.value = el; };
const setSalespersonChartRef = (el) => { salespersonChartRef.value = el; };
const setProfitTrendChartRef = (el) => { profitTrendChartRef.value = el; };
const setProfitByProductChartRef = (el) => { profitByProductChartRef.value = el; };

const largeFilesColumns = computed(() => [
  { key: 'index', label: '#', width: '60px' },
  { key: 'name', label: t('stats.fileName') },
  { key: 'type', label: t('stats.fileType') },
  { key: 'size', label: t('stats.fileSize'), align: 'right' },
]);

const chartRefs = {
  trendChartRef,
  typeChartRef,
  salesTrendChartRef,
  topProductsChartRef,
  salespersonChartRef,
  profitTrendChartRef,
  profitByProductChartRef,
};

let chartInstances = null;
let chartRenderTimer = null;

const clearChartRenderTimer = () => {
  if (chartRenderTimer) {
    clearTimeout(chartRenderTimer);
    chartRenderTimer = null;
  }
};

const destroyAllCharts = () => {
  if (!chartInstances) return;
  for (const instance of Object.values(chartInstances)) {
    instance?.destroy?.();
  }
  chartInstances = null;
};

const createCharts = () => {
  try {
    destroyAllCharts();
    chartInstances = createAllCharts(stats.value, chartRefs, t) || null;
  } catch (chartErr) {
    // setTimeout 回调与主题 Observer 回调都在 try/catch 之外执行，
    // 单张图表异常不能以未捕获异常的形式打断整个页面
    console.warn('Charts failed to render:', chartErr);
  }
};

const isStoreScoped = computed(() => Array.isArray(stats.value?.scopedStores));

const scopedStatusCards = computed(() => {
  const dist = stats.value?.orders?.statusDistribution || {};
  return [
    { status: 'pending', label: t('order.statuses.pending', '待处理'), count: dist.pending || 0, icon: 'clock', tone: 'warning' },
    { status: 'confirmed', label: t('order.statuses.confirmed', '已确认'), count: dist.confirmed || 0, icon: 'check-circle', tone: 'info' },
    { status: 'production', label: t('order.statuses.production', '生产中'), count: dist.production || 0, icon: 'cog-8-tooth', tone: 'primary' },
    { status: 'shipping', label: t('order.statuses.shipping', '配送中'), count: dist.shipping || 0, icon: 'truck', tone: 'info' },
    { status: 'arrived', label: t('order.statuses.arrived', '已到货'), count: dist.arrived || 0, icon: 'inbox', tone: 'primary' },
    {
      status: 'fulfilled',
      label: t('order.statuses.fulfilled', '已完成'),
      count: Number(dist.fulfilled || 0) + Number(dist.delivered || 0),
      icon: 'check-circle',
      tone: 'success',
    },
  ];
});

const loadStats = async () => {
  loading.value = true;
  error.value = '';
  errorCode.value = null;
  try {
    const response = await authFetch(API.STATS);
    // authFetch 对非 2xx 已抛 AppError；这里兜底仅防后端返回异常成功响应
    if (!response.ok) throw new Error(t('common.error.requestFailed', '请求失败'));

    const json = await response.json();
    const raw = json.data || json;
    if (Array.isArray(raw?.scopedStores)) {
      stats.value = {
        ...raw,
        charts: {
          salesTrend: (raw.orders?.recentTrend || []).map((row) => ({
            date: row.date,
            orderCount: Number(row.count || 0),
          })),
        },
      };
    } else {
      stats.value = raw;
    }

    await nextTick();
    try {
      clearChartRenderTimer();
      chartRenderTimer = setTimeout(() => {
        chartRenderTimer = null;
        createCharts();
      }, 100);
    } catch (chartErr) {
      console.warn('Charts failed to render:', chartErr);
    }
  } catch (err) {
    console.error(err);
    const code = classifyError(err);
    errorCode.value = code;
    if (!isAuthError(code)) {
      if (!stats.value) {
        error.value = t('stats.loadError');
      }
      addToast({ message: t('stats.loadError'), type: 'error' });
    } else {
      error.value = extractErrorMessage(err, t('common.error.forbidden'));
    }
  } finally {
    loading.value = false;
  }
};

// keep-alive 失活（deactivated）不会触发 onUnmounted，setInterval 与
// MutationObserver 若只挂在 onUnmounted 上，切走后仍会在后台每 5 分钟
// 打重统计接口。改为 onActivated/onDeactivated 成对启停。
let pollTimer = null;
// 深/浅色切换 → 重建图表配色（与 Dashboard 共用 useChartTheme）
const chartThemeWatcher = useChartTheme(() => {
  configureChartDefaults();
  createCharts();
});

const startBackgroundJobs = () => {
  if (pollTimer) return;
  // P-L3：后台标签页暂停轮询，避免不可见时持续打重统计接口
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') {
      loadStats();
    }
  }, 300000);

  chartThemeWatcher.start();
};

const stopBackgroundJobs = () => {
  clearChartRenderTimer();
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  chartThemeWatcher.stop();
};

onMounted(() => {
  loadStats();
  startBackgroundJobs();
});

onActivated(() => {
  if (!stats.value && !loading.value) {
    loadStats();
  }
  startBackgroundJobs();
});

onDeactivated(() => {
  stopBackgroundJobs();
});

onUnmounted(() => {
  stopBackgroundJobs();
  destroyAllCharts();
});
</script>

<style scoped>
@keyframes fade-in-up {
  from {
    opacity: 0;
    transform: translateY(20px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.animate-fade-in-up {
  animation: fade-in-up 0.6s cubic-bezier(0.16, 1, 0.3, 1) forwards;
}
</style>
