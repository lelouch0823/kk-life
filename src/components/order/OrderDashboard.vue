<template>
  <div class="space-y-3">
    <!-- 加载失败提示：与"0 单"明确区分并提供重试 -->
    <div
      v-if="!loading && loadError"
      class="flex items-center justify-between gap-3 rounded-xl border border-(--color-warning-border) bg-(--color-warning-bg) px-4 py-2.5 text-sm"
    >
      <span class="text-(--color-warning-text)">{{ loadError }}</span>
      <AppButton variant="secondary" size="sm" :text="t('common.action.retry')" @click="loadStats" />
    </div>

    <div class="grid grid-cols-2 gap-3 sm:gap-4">
    <MetricTile
      :label="t('dashboard.todayOrders')"
      :value="loading ? '' : stats.todayCount"
      icon="clock"
      tone="info"
      clickable
      @click="$emit('filter', 'today')"
    >
      <template v-if="loading" #value>
        <span class="bg-info/10 inline-block h-9 w-12 animate-pulse rounded-lg"></span>
      </template>
    </MetricTile>

    <MetricTile
      :label="t('dashboard.pendingOrders')"
      :value="loading ? '' : stats.pendingCount"
      icon="exclamation-circle"
      tone="warning"
      clickable
      @click="$emit('filter', 'pending')"
    >
      <template v-if="loading" #value>
        <span class="bg-warning/10 inline-block h-9 w-12 animate-pulse rounded-lg"></span>
      </template>
    </MetricTile>

    <MetricTile
      :label="t('order.dashboard.weekOrders')"
      :value="loading ? '' : stats.weekCount"
      icon="chart-bar"
      tone="success"
    >
      <template v-if="loading" #value>
        <span class="bg-success/10 inline-block h-9 w-12 animate-pulse rounded-lg"></span>
      </template>
    </MetricTile>

    <MetricTile
      :label="t('order.dashboard.awaitingDelivery')"
      :value="loading ? '' : stats.awaitingDeliveryCount"
      icon="truck"
      tone="primary"
      clickable
      @click="$emit('filter', 'awaiting_delivery')"
    >
      <template v-if="loading" #value>
        <span class="bg-primary/10 inline-block h-9 w-12 animate-pulse rounded-lg"></span>
      </template>
    </MetricTile>

    <MetricTile
      :label="t('order.dashboard.delivered')"
      :value="loading ? '' : stats.deliveredCount"
      icon="check-badge"
      tone="success"
      clickable
      @click="$emit('filter', 'delivered')"
    >
      <template v-if="loading" #value>
        <span class="bg-success/10 inline-block h-9 w-12 animate-pulse rounded-lg"></span>
      </template>
    </MetricTile>

    <MetricTile
      :label="t('order.dashboard.partiallyReturned')"
      :value="loading ? '' : stats.partiallyReturnedCount"
      icon="arrow-uturn-left"
      tone="warning"
      clickable
      @click="$emit('filter', 'partially_returned')"
    >
      <template v-if="loading" #value>
        <span class="bg-warning/10 inline-block h-9 w-12 animate-pulse rounded-lg"></span>
      </template>
    </MetricTile>

    <MetricTile
      :label="t('order.dashboard.returned')"
      :value="loading ? '' : stats.returnedCount"
      icon="archive-box-arrow-down"
      tone="danger"
      clickable
      @click="$emit('filter', 'returned')"
    >
      <template v-if="loading" #value>
        <span class="bg-danger/10 inline-block h-9 w-12 animate-pulse rounded-lg"></span>
      </template>
    </MetricTile>

    <MetricTile
      :label="t('order.dashboard.statusDistribution')"
      :value="''"
      icon="chart-pie"
      tone="primary"
      clickable
      @click="showChartModal = true"
    >
      <template #value>
        <div v-if="!loading" class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 sm:mt-3">
          <span class="inline-flex items-center gap-1.5 text-xs font-semibold text-(--text-main)">
            <span class="bg-success ring-success/20 size-2.5 rounded-full ring-2"></span>
            {{ stats.statusDistribution?.confirmed || 0 }}
          </span>
          <span class="inline-flex items-center gap-1.5 text-xs font-semibold text-(--text-main)">
            <span class="bg-warning ring-warning/20 size-2.5 rounded-full ring-2"></span>
            {{ stats.statusDistribution?.pending || 0 }}
          </span>
          <span class="inline-flex items-center gap-1.5 text-xs font-semibold text-(--text-main)">
            <span class="bg-danger ring-danger/20 size-2.5 rounded-full ring-2"></span>
            {{ stats.statusDistribution?.rejected || 0 }}
          </span>
        </div>
        <div v-else class="mt-2 flex h-6 items-center sm:mt-3">
          <span class="bg-primary/10 inline-block h-5 w-24 animate-pulse rounded-lg"></span>
        </div>
      </template>
    </MetricTile>
    </div>
  </div>

  <StatusChartModal v-model="showChartModal" :distribution="stats.statusDistribution" />
</template>

<script setup>
import { ref, onMounted, onActivated } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { API } from '@/utils/constants';
import StatusChartModal from './StatusChartModal.vue';
import MetricTile from '@/design-system/composed/MetricTile.vue';
import AppButton from '@/components/ui/AppButton.vue';

defineEmits(['filter']);

const { t } = useI18n();
const { authFetch } = useAuth();

const loading = ref(true);
const showChartModal = ref(false);
const stats = ref({
  todayCount: 0,
  pendingCount: 0,
  weekCount: 0,
  awaitingDeliveryCount: 0,
  deliveredCount: 0,
  partiallyReturnedCount: 0,
  returnedCount: 0,
  statusDistribution: {},
  deliveryStatusDistribution: {},
});

const loadError = ref('');

const loadStats = async () => {
  loading.value = true;
  loadError.value = '';
  try {
    const res = await authFetch(API.MANAGE_DASHBOARD_STATS);
    const result = await res.json();
    if (result.success) {
      stats.value = result.data;
    } else {
      // 失败时必须可感知，避免用户把失败当成"今日 0 单"
      loadError.value = result.message || t('common.loadFailed');
    }
  } catch (e) {
    console.warn('Failed to load order stats:', e);
    loadError.value = e?.message || t('common.networkError');
  } finally {
    loading.value = false;
  }
};

onMounted(loadStats);
onActivated(loadStats);
</script>
