<template>
  <section class="space-y-4">
    <!-- 错误态（保持 stats-error / stats-retry 契约） -->
    <div
      v-if="error"
      class="flex flex-col items-start gap-3 rounded-xl border border-(--border-danger) bg-(--color-danger-bg) p-4 sm:flex-row sm:items-center sm:justify-between"
      data-testid="stats-error"
      role="alert"
    >
      <div class="flex items-start gap-2.5">
        <AppIcon
          name="exclamation-triangle"
          class="mt-0.5 size-5 shrink-0 text-(--color-danger-text)"
        />
        <p class="text-sm text-(--color-danger-text)">{{ error }}</p>
      </div>
      <AppButton
        variant="primary"
        size="sm"
        class="sales-spring-press !min-h-11 shrink-0 !rounded-lg px-4"
        data-testid="stats-retry"
        @click="loadStats"
      >
        {{ t('common.retry') }}
      </AppButton>
    </div>

    <!-- 空数据态 -->
    <div
      v-else-if="!loading && isEmptyStats"
      class="rounded-xl border border-dashed border-(--border-color) bg-(--bg-card) px-5 py-8 text-center"
      data-testid="stats-empty"
    >
      <AppIcon name="chart-bar" class="mx-auto mb-2 size-7 text-(--text-muted) opacity-60" />
      <p class="text-sm text-(--text-secondary)">{{ t('common.noData') }}</p>
    </div>

    <!-- Editorial Ivory / Obsidian Dark 业绩概览卡片与全端趋势图 -->
    <div v-else class="space-y-4">
      <div class="grid grid-cols-2 gap-3 sm:gap-4">
        <!-- 累计订单 -->
        <article
          class="sales-stagger-item rounded-xl border border-(--border-color) bg-(--bg-card) p-4"
          style="box-shadow: var(--shadow-card); --sales-stagger-idx: 0"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-medium text-(--text-secondary)">
              {{ t('salesStats.totalOrders') }}
            </span>
            <span class="flex size-7 items-center justify-center rounded-full bg-(--bg-muted)">
              <AppIcon name="shopping-bag" class="size-3.5 text-(--text-secondary)" />
            </span>
          </div>
          <div class="mt-2.5 flex min-h-9 items-baseline gap-2">
            <span
              v-if="loading"
              class="sales-skeleton-shimmer inline-block h-7 w-14 rounded-md"
            />
            <span
              v-else
              :key="`total-${stats.totalOrders}`"
              class="sales-editorial-serif sales-num-pop text-3xl leading-none font-medium text-(--text-main) tabular-nums"
            >
              {{ stats.totalOrders }}
            </span>
          </div>
        </article>

        <!-- 已完成订单 + 完成率 -->
        <article
          class="sales-stagger-item rounded-xl border border-(--border-color) bg-(--bg-card) p-4"
          style="box-shadow: var(--shadow-card); --sales-stagger-idx: 1"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-medium text-(--text-secondary)">
              {{ t('salesStats.completedOrders') }}
            </span>
            <span
              class="flex size-7 items-center justify-center rounded-full bg-(--color-success-bg)"
            >
              <AppIcon name="check-circle" class="size-3.5 text-(--color-success-text)" />
            </span>
          </div>
          <div class="mt-2.5 flex min-h-9 flex-wrap items-baseline justify-between gap-1.5">
            <span
              v-if="loading"
              class="sales-skeleton-shimmer inline-block h-7 w-14 rounded-md"
            />
            <template v-else>
              <span
                :key="`completed-${stats.completedOrders}`"
                class="sales-editorial-serif sales-num-pop text-3xl leading-none font-medium text-(--color-success-text) tabular-nums"
              >
                {{ stats.completedOrders }}
              </span>
              <span
                class="sales-editorial-mono rounded-full border border-(--border-success) bg-(--color-success-bg) px-2 py-0.5 text-[11px] font-medium text-(--color-success-text)"
              >
                {{ t('sales.stats.completionRate', '完成率') }} {{ completionRate }}%
              </span>
            </template>
          </div>
        </article>

        <!-- 近 30 天单量 + 7天/14天/30天 趋势图（移动端与桌面端均完整展示） -->
        <article
          class="sales-stagger-item col-span-2 rounded-xl border border-(--border-color) bg-(--bg-card) p-4 sm:p-5"
          style="box-shadow: var(--shadow-card); --sales-stagger-idx: 2"
        >
          <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div class="flex items-start justify-between gap-3">
              <div>
                <p class="text-xs font-medium text-(--text-secondary)">
                  {{ t('salesStats.monthOrders') }}
                </p>
                <div class="mt-1.5 flex min-h-9 items-baseline gap-2">
                  <span
                    v-if="loading"
                    class="sales-skeleton-shimmer inline-block h-7 w-16 rounded-md"
                  />
                  <span
                    v-else
                    :key="`month-${stats.monthOrders}`"
                    class="sales-editorial-serif sales-num-pop text-3xl leading-none font-medium tabular-nums"
                    style="color: var(--sales-gold-deep)"
                  >
                    {{ stats.monthOrders }}
                  </span>
                </div>
              </div>

              <AppButton
                variant="ghost"
                size="sm"
                :loading="loading && hasLoadedOnce"
                :aria-label="t('common.refresh', '刷新')"
                class="sales-spring-press min-h-11 min-w-11 !size-11 shrink-0 !rounded-full !p-0 text-(--text-secondary) sm:hidden"
                @click="loadStats"
              >
                <template #icon-left>
                  <AppIcon name="arrow-path" class="size-4" />
                </template>
              </AppButton>
            </div>

            <!-- 周期切换胶囊（7天 / 14天 / 30天） -->
            <div class="flex flex-wrap items-center gap-1.5">
              <div
                class="inline-flex rounded-lg border border-(--border-color) bg-(--bg-muted) p-0.5"
                role="group"
                :aria-label="t('sales.stats.trendTitle', '下单趋势')"
              >
                <AppButton
                  v-for="period in periodOptions"
                  :key="period.days"
                  :variant="selectedPeriod === period.days ? 'primary' : 'ghost'"
                  size="sm"
                  :aria-pressed="selectedPeriod === period.days"
                  class="sales-spring-press !min-h-11 !rounded-md px-3 text-xs font-medium"
                  :data-testid="`stats-period-${period.days}`"
                  @click="selectedPeriod = period.days"
                >
                  {{ period.label }}
                </AppButton>
              </div>

              <AppButton
                variant="ghost"
                size="sm"
                :loading="loading && hasLoadedOnce"
                :aria-label="t('common.refresh', '刷新')"
                class="sales-spring-press hidden min-h-11 min-w-11 !size-11 shrink-0 !rounded-full !p-0 text-(--text-secondary) sm:inline-flex"
                @click="loadStats"
              >
                <template #icon-left>
                  <AppIcon name="arrow-path" class="size-4" />
                </template>
              </AppButton>
            </div>
          </div>

          <!-- 趋势可视化与区间统计摘要 -->
          <div class="mt-4 border-t border-(--border-subtle) pt-4">
            <div v-if="loading" class="space-y-3">
              <div class="grid grid-cols-3 gap-2">
                <div class="sales-skeleton-shimmer h-10 rounded-lg" />
                <div class="sales-skeleton-shimmer h-10 rounded-lg" />
                <div class="sales-skeleton-shimmer h-10 rounded-lg" />
              </div>
              <div class="sales-skeleton-shimmer h-20 w-full rounded-lg" />
            </div>

            <Transition v-else name="sales-panel-fade" mode="out-in">
              <div
                v-if="displayedTrend.length > 0"
                :key="`trend-${selectedPeriod}`"
                class="space-y-3"
                data-testid="stats-trend-chart"
              >
                <!-- 区间摘要指标 -->
                <div class="grid grid-cols-3 gap-2">
                  <div class="rounded-lg bg-(--bg-muted)/60 px-2.5 py-2">
                    <p class="text-[11px] text-(--text-muted)">
                      {{ t('sales.stats.periodOrders', '区间单量') }}
                    </p>
                    <p class="sales-editorial-mono mt-0.5 text-sm font-semibold text-(--text-main)">
                      {{ periodTotal }}
                    </p>
                  </div>
                  <div class="rounded-lg bg-(--bg-muted)/60 px-2.5 py-2">
                    <p class="text-[11px] text-(--text-muted)">
                      {{ t('sales.stats.dailyAvg', '日均') }}
                    </p>
                    <p class="sales-editorial-mono mt-0.5 text-sm font-semibold text-(--text-main)">
                      {{ periodDailyAvg }}
                    </p>
                  </div>
                  <div class="rounded-lg bg-(--bg-muted)/60 px-2.5 py-2">
                    <p class="text-[11px] text-(--text-muted)">
                      {{ t('sales.stats.peakDay', '峰值') }}
                    </p>
                    <p
                      class="sales-editorial-mono mt-0.5 text-sm font-semibold"
                      style="color: var(--sales-gold-deep)"
                    >
                      {{ periodPeak }}
                    </p>
                  </div>
                </div>

                <!-- 柱状趋势条 -->
                <div
                  class="flex h-20 w-full items-end gap-1 rounded-lg bg-(--bg-page) px-2.5 pt-3 pb-2"
                  role="img"
                  :aria-label="t('sales.stats.trendTitle', '下单趋势')"
                >
                  <div
                    v-for="day in displayedTrend"
                    :key="day.date"
                    class="min-w-0 flex-1 rounded-t-sm transition-[height,opacity] duration-300"
                    :style="resolveBarStyle(day)"
                    :title="`${day.date}: ${day.count}`"
                  />
                </div>

                <!-- 始末日期轴 -->
                <div
                  class="sales-editorial-mono flex items-center justify-between text-[10px] text-(--text-muted)"
                >
                  <span>{{ formatAxisDate(displayedTrend[0]?.date) }}</span>
                  <span v-if="midTrendDate">{{ formatAxisDate(midTrendDate) }}</span>
                  <span>{{ formatAxisDate(displayedTrend[displayedTrend.length - 1]?.date) }}</span>
                </div>
              </div>
            </Transition>
          </div>
        </article>
      </div>
    </div>
  </section>
</template>

<script setup>
import { ref, onMounted, computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { API } from '@/utils/constants';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const { t } = useI18n();
const { requestSales } = useRequestAdapters();
const loading = ref(true);
const hasLoadedOnce = ref(false);
const error = ref('');
const selectedPeriod = ref(14);
const stats = ref({
  totalOrders: 0,
  completedOrders: 0,
  monthOrders: 0,
  monthlyTrend: [],
});
let statsRequestId = 0;

const periodOptions = computed(() => [
  { days: 7, label: t('sales.stats.period7d', '近 7 天') },
  { days: 14, label: t('sales.stats.period14d', '近 14 天') },
  { days: 30, label: t('sales.stats.period30d', '近 30 天') },
]);

const normalizedTrend = computed(() =>
  Array.isArray(stats.value?.monthlyTrend)
    ? stats.value.monthlyTrend.map((day, idx) => ({
        date: String(day?.date || `day-${idx}`),
        count: Math.max(0, Number(day?.count || 0)),
      }))
    : []
);

const displayedTrend = computed(() => {
  if (normalizedTrend.value.length === 0) return [];
  return normalizedTrend.value.slice(-selectedPeriod.value);
});

const periodTotal = computed(() =>
  displayedTrend.value.reduce((sum, day) => sum + day.count, 0)
);

const periodDailyAvg = computed(() => {
  if (displayedTrend.value.length === 0) return '0.0';
  return (periodTotal.value / displayedTrend.value.length).toFixed(1);
});

const periodPeak = computed(() => {
  if (displayedTrend.value.length === 0) return 0;
  return Math.max(...displayedTrend.value.map((d) => d.count));
});

const maxCount = computed(() => periodPeak.value || 1);

const midTrendDate = computed(() => {
  const len = displayedTrend.value.length;
  if (len < 5) return '';
  return displayedTrend.value[Math.floor(len / 2)]?.date || '';
});

const completionRate = computed(() => {
  const total = Number(stats.value?.totalOrders || 0);
  const completed = Number(stats.value?.completedOrders || 0);
  if (total <= 0) return 0;
  return Math.min(100, Math.round((completed / total) * 100));
});

const isEmptyStats = computed(
  () =>
    stats.value.totalOrders === 0 &&
    stats.value.completedOrders === 0 &&
    stats.value.monthOrders === 0 &&
    normalizedTrend.value.length === 0
);

const resolveBarStyle = (day) => {
  const hasOrder = day.count > 0;
  const isPeak = hasOrder && day.count === periodPeak.value;
  const heightPct = hasOrder ? Math.max(14, Math.round((day.count / maxCount.value) * 100)) : 8;
  return {
    height: `${heightPct}%`,
    backgroundColor: isPeak
      ? 'var(--sales-gold-deep)'
      : hasOrder
        ? 'var(--sales-gold)'
        : 'var(--border-color)',
    opacity: hasOrder ? (isPeak ? 1 : 0.72) : 0.55,
  };
};

const formatAxisDate = (raw) => {
  const text = String(raw || '');
  const parts = text.split('-');
  if (parts.length === 3) {
    return `${parts[1]}-${parts[2]}`;
  }
  return text;
};

const loadStats = async () => {
  const requestId = ++statsRequestId;

  loading.value = true;
  error.value = '';
  try {
    const res = await requestSales(API.SALES_STATS, {
      credentials: 'include',
    });
    const result = await res.json();
    if (requestId !== statsRequestId) return false;
    if (result.success) {
      stats.value = {
        totalOrders: Number(result.data?.totalOrders || 0),
        completedOrders: Number(result.data?.completedOrders || 0),
        monthOrders: Number(result.data?.monthOrders || 0),
        monthlyTrend: Array.isArray(result.data?.monthlyTrend) ? result.data.monthlyTrend : [],
      };
      hasLoadedOnce.value = true;
      return true;
    }
    error.value = result.error || result.message || t('common.loadFailed');
    return false;
  } catch (e) {
    if (requestId !== statsRequestId) return false;
    error.value = e?.data?.error || e?.message || t('common.networkError');
    return false;
  } finally {
    if (requestId === statsRequestId) {
      loading.value = false;
    }
  }
};

onMounted(loadStats);
</script>
