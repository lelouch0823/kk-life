<template>
  <!-- 加载骨架：与展开态近似等高，防止首屏 CLS -->
  <div
    v-if="showSkeleton"
    data-testid="sales-order-pulse-skeleton"
    aria-hidden="true"
    class="rounded-2xl border border-(--border-color) bg-(--bg-card) px-3.5 py-3 shadow-card"
  >
    <div class="flex items-center justify-between">
      <div class="sales-skeleton-shimmer h-4 w-40 rounded-full" />
      <div class="sales-skeleton-shimmer h-3 w-14 rounded-full" />
    </div>
    <div class="mt-3 grid grid-cols-4 gap-2">
      <div v-for="i in 4" :key="i" class="sales-skeleton-shimmer h-14 rounded-xl" />
    </div>
  </div>

  <!-- 折叠态：38px 极细单行条 -->
  <div
    v-else-if="isCollapsed && pulseData"
    class="flex h-[38px] items-center justify-between rounded-2xl border border-(--border-color) bg-(--bg-card) px-3.5 shadow-card"
  >
    <AppButton
      variant="ghost"
      block
      after:content-none
      data-testid="sales-order-pulse-collapsed-bar"
      :aria-expanded="false"
      :aria-label="t('sales.orders.pulse.expand')"
      class="!h-full !min-h-0 !justify-between !rounded-none !border-0 !bg-transparent !p-0 text-xs font-normal text-(--text-secondary) hover:!bg-transparent"
      @click="toggleCollapsed"
    >
      <span class="flex min-w-0 flex-1 items-center justify-between gap-2 text-left">
        <span class="truncate">
          <span class="font-medium text-(--text-main)">{{
            t('sales.orders.pulse.collapsedTitle')
          }}</span>
          <span class="mx-1.5 text-(--text-muted)">·</span
          >{{ t('sales.orders.pulse.shortPending') }}
          <span class="font-semibold tabular-nums text-(--text-main)">{{ breakdown.pending }}</span>
          <span class="mx-1.5 text-(--text-muted)">·</span>{{ t('sales.orders.pulse.shortFollow') }}
          <span class="font-semibold tabular-nums text-(--text-main)">{{
            breakdown.inProgress
          }}</span>
          <span class="mx-1.5 text-(--text-muted)">·</span
          >{{ t('sales.orders.pulse.shortArrived') }}
          <span
            class="font-semibold tabular-nums"
            :class="breakdown.arrived > 0 ? 'text-(--color-success-text)' : 'text-(--text-main)'"
            >{{ breakdown.arrived }}</span
          >
        </span>
        <span class="inline-flex shrink-0 items-center gap-1 text-(--sales-gold-deep)">
          {{ t('sales.orders.pulse.expand') }}
          <AppIcon name="chevron-down" class="size-3.5" />
        </span>
      </span>
    </AppButton>
  </div>

  <!-- 零单新销售极简空态引导条（不展示 4 个 0） -->
  <div
    v-else-if="isEmptyOrders"
    data-testid="sales-order-pulse-empty"
    class="rounded-2xl border border-(--border-color) bg-(--bg-card) px-3.5 py-2.5 shadow-card"
  >
    <AppButton
      variant="ghost"
      block
      after:content-none
      data-testid="sales-order-pulse-empty-cta"
      class="!h-auto !min-h-0 !justify-between !rounded-none !border-0 !bg-transparent !p-0 text-left font-normal hover:!bg-transparent"
      @click="emit('browse')"
    >
      <span class="flex w-full items-center justify-between gap-2 text-left">
        <span class="min-w-0">
          <span class="sales-editorial-serif block text-sm font-medium text-(--text-main)">
            {{ t('sales.orders.pulse.emptyTitle') }}
          </span>
          <span class="mt-0.5 block text-xs text-(--text-secondary)">
            {{ t('sales.orders.pulse.emptyHint') }}
          </span>
        </span>
        <span class="shrink-0 text-xs font-medium text-(--sales-gold-deep)">
          {{ t('sales.orders.pulse.emptyAction') }} →
        </span>
      </span>
    </AppButton>
  </div>

  <!-- 展开态：轻量紧凑卡片 -->
  <section
    v-else-if="pulseData"
    data-testid="sales-order-pulse-card"
    :aria-label="t('sales.orders.pulse.title')"
    class="rounded-2xl border border-(--border-color) bg-(--bg-card) px-3.5 py-2.5 shadow-card"
  >
    <div class="flex items-center justify-between gap-2">
      <div class="flex min-w-0 items-baseline gap-2 overflow-hidden">
        <h2 class="sales-editorial-serif shrink-0 text-sm font-medium text-(--text-main)">
          {{ t('sales.orders.pulse.title') }}
        </h2>
        <span class="truncate text-xs tabular-nums text-(--text-secondary)">
          {{ t('sales.orders.pulse.monthOrders', { count: pulseData.monthOrders }) }} ·
          {{ t('sales.orders.pulse.totalOrders', { count: pulseData.totalOrders }) }}
        </span>
      </div>
      <div class="flex shrink-0 items-center gap-1">
        <AppButton
          variant="ghost"
          size="xs"
          after:content-none
          data-testid="sales-order-pulse-view-all"
          class="!h-8 !rounded-full !px-2 text-xs font-medium text-(--text-secondary) hover:!bg-(--bg-muted) hover:!text-(--text-main)"
          @click="goToOrdersList()"
        >
          {{ t('sales.orders.pulse.viewAll') }} →
        </AppButton>
        <AppButton
          variant="ghost"
          icon-only
          shape="circle"
          :tooltip-disabled="true"
          after:content-none
          data-testid="sales-order-pulse-collapse"
          :aria-label="t('sales.orders.pulse.collapse')"
          :aria-expanded="true"
          class="!size-8 !p-0 !text-(--text-secondary) hover:!bg-(--bg-muted) hover:!text-(--text-main)"
          @click="toggleCollapsed"
        >
          <template #icon-left>
            <AppIcon name="chevron-up" class="size-4" />
          </template>
        </AppButton>
      </div>
    </div>

    <div class="mt-2 grid grid-cols-4 gap-2">
      <!-- 待审核 -->
      <AppButton
        variant="ghost"
        block
        after:content-none
        data-testid="sales-order-pulse-pending"
        class="!h-auto !min-h-0 !block !rounded-xl !bg-(--bg-muted) !p-2 text-left font-normal hover:!bg-(--bg-hover)"
        @click="goToOrdersList('pending')"
      >
        <span class="flex w-full flex-col items-start gap-1 text-left">
          <span class="flex items-center gap-1.5 text-xs text-(--text-secondary)">
            <span
              v-if="breakdown.pending > 0"
              class="size-1.5 shrink-0 rounded-full bg-(--sales-gold)"
            />
            <span class="truncate">{{ t('sales.orders.pulse.pending') }}</span>
          </span>
          <span
            class="block text-lg leading-tight font-semibold tabular-nums"
            :class="breakdown.pending > 0 ? 'text-(--color-warning-text)' : 'text-(--text-main)'"
          >
            {{ breakdown.pending }}
          </span>
        </span>
      </AppButton>

      <!-- 跟进中 -->
      <AppButton
        variant="ghost"
        block
        after:content-none
        data-testid="sales-order-pulse-in-progress"
        class="!h-auto !min-h-0 !block !rounded-xl !bg-(--bg-muted) !p-2 text-left font-normal hover:!bg-(--bg-hover)"
        @click="goToOrdersList('in_progress')"
      >
        <span class="flex w-full flex-col items-start gap-1 text-left">
          <span class="flex items-center gap-1.5 text-xs text-(--text-secondary)">
            <span class="truncate">{{ t('sales.orders.pulse.followUp') }}</span>
          </span>
          <span
            class="block text-lg leading-tight font-semibold tabular-nums"
            :class="breakdown.inProgress > 0 ? 'text-(--color-info-text)' : 'text-(--text-main)'"
          >
            {{ breakdown.inProgress }}
          </span>
        </span>
      </AppButton>

      <!-- 已到货 -->
      <AppButton
        variant="ghost"
        block
        after:content-none
        data-testid="sales-order-pulse-arrived"
        class="!h-auto !min-h-0 !block !rounded-xl !p-2 text-left font-normal"
        :class="
          breakdown.arrived > 0
            ? '!bg-(--color-success-bg)'
            : '!bg-(--bg-muted) hover:!bg-(--bg-hover)'
        "
        @click="goToOrdersList('arrived')"
      >
        <span class="flex w-full flex-col items-start gap-1 text-left">
          <span class="flex items-center gap-1.5 text-xs text-(--text-secondary)">
            <span
              v-if="breakdown.arrived > 0"
              class="size-1.5 shrink-0 rounded-full bg-(--color-success)"
            />
            <span class="truncate">{{ t('sales.orders.pulse.arrived') }}</span>
          </span>
          <span
            class="block text-lg leading-tight font-semibold tabular-nums"
            :class="breakdown.arrived > 0 ? 'text-(--color-success-text)' : 'text-(--text-main)'"
          >
            {{ breakdown.arrived }}
          </span>
        </span>
      </AppButton>

      <!-- 已完成 -->
      <AppButton
        variant="ghost"
        block
        after:content-none
        data-testid="sales-order-pulse-completed"
        class="!h-auto !min-h-0 !block !rounded-xl !bg-(--bg-muted) !p-2 text-left font-normal hover:!bg-(--bg-hover)"
        @click="goToOrdersList('completed')"
      >
        <span class="flex w-full flex-col items-start gap-1 text-left">
          <span class="flex items-center gap-1.5 text-xs text-(--text-secondary)">
            <span class="truncate">{{ t('sales.orders.pulse.completed') }}</span>
          </span>
          <span
            class="block text-lg leading-tight font-semibold tabular-nums text-(--text-secondary)"
          >
            {{ breakdown.completed }}
          </span>
        </span>
      </AppButton>
    </div>

    <!-- 底部单行快捷跟进提醒（仅存在待审核/已到货行动项时显示） -->
    <AppButton
      v-if="latestActionable"
      variant="ghost"
      block
      after:content-none
      data-testid="sales-order-pulse-actionable"
      class="!mt-2 !h-8 !min-h-0 !justify-between !rounded-lg !bg-(--sales-gold-soft) !px-2.5 text-xs font-normal hover:!opacity-90"
      @click="goToOrderDetail(latestActionable.id)"
    >
      <span class="flex min-w-0 flex-1 items-center gap-1.5 text-left">
        <span
          class="shrink-0 font-medium"
          :class="
            latestActionable.status === 'arrived'
              ? 'text-(--color-success-text)'
              : 'text-(--color-warning-text)'
          "
        >
          {{
            latestActionable.status === 'arrived'
              ? t('sales.orders.pulse.arrived')
              : t('sales.orders.pulse.pending')
          }}
        </span>
        <span class="text-(--text-muted)">·</span>
        <span class="shrink-0 font-medium tabular-nums text-(--text-main)">{{
          latestActionable.orderNo
        }}</span>
        <span v-if="latestActionable.summaryName" class="truncate text-(--text-secondary)">
          （{{ latestActionable.summaryName }}）
        </span>
      </span>
      <span class="ml-2 shrink-0 text-(--sales-gold-deep)"
        >{{ t('sales.orders.pulse.followAction') }} →</span
      >
    </AppButton>
  </section>
</template>

<script setup>
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useSalesOrderPulse } from '@/composables/sales/useSalesOrderPulse';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppButton from '@/components/ui/AppButton.vue';

defineOptions({ name: 'SalesOrderPulseCard' });

const emit = defineEmits(['browse']);

const COLLAPSED_STORAGE_KEY = 'sales-order-pulse-collapsed-v1';

const router = useRouter();
const { t } = useI18n();
const { pulseData, pulseLoading, refresh } = useSalesOrderPulse();
const { subscribeModule, getTopicVersion } = useAppRefreshBus();

const readInitialCollapsed = () => {
  try {
    return localStorage.getItem(COLLAPSED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
};

const isCollapsed = ref(readInitialCollapsed());

const toggleCollapsed = () => {
  isCollapsed.value = !isCollapsed.value;
  try {
    localStorage.setItem(COLLAPSED_STORAGE_KEY, isCollapsed.value ? '1' : '0');
  } catch {
    // 隐私模式或存储满时仅保留会话内状态
  }
};

const breakdown = computed(() => {
  const b = pulseData.value?.statusBreakdown;
  return {
    pending: Number(b?.pending || 0),
    inProgress: Number(b?.inProgress || 0),
    arrived: Number(b?.arrived || 0),
    completed: Number(b?.completed || 0),
    rejected: Number(b?.rejected || 0),
  };
});

const showSkeleton = computed(() => pulseLoading.value && !pulseData.value);
const isEmptyOrders = computed(
  () => !pulseLoading.value && Boolean(pulseData.value) && pulseData.value.totalOrders === 0
);
const latestActionable = computed(() => pulseData.value?.latestActionableOrder || null);

const goToOrdersList = (statusQuery) => {
  router.push(
    statusQuery ? `/sales/orders?status=${encodeURIComponent(statusQuery)}` : '/sales/orders'
  );
};

const goToOrderDetail = (id) => {
  if (!id) return;
  router.push(`/sales/orders/${encodeURIComponent(String(id))}`);
};

// Keep-Alive 安全的事件总线订阅：失活期间记录版本脏标记，激活后一次性静默补刷
let isActiveView = true;
let lastSeenOrderTopicVersion = 0;
let refreshTimer = null;

const refreshSilently = async (force = false) => {
  await refresh({ force });
  lastSeenOrderTopicVersion = getTopicVersion('orders');
};

const scheduleRefreshFromBus = () => {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (!isActiveView) return;
    void refreshSilently(true);
  }, 120);
};

const unsubscribeOrders = subscribeModule('orders', scheduleRefreshFromBus);
const unsubscribeSalesOrders = subscribeModule('sales-orders', scheduleRefreshFromBus);

// setup 阶段同步启动首次刷新（同步置 pulseLoading=true 使首帧即渲染骨架；命中缓存或 inflight 时零额外请求）
lastSeenOrderTopicVersion = getTopicVersion('orders');
void refreshSilently(false);

onMounted(() => {
  lastSeenOrderTopicVersion = getTopicVersion('orders');
});

onActivated(() => {
  const wasInactive = !isActiveView;
  isActiveView = true;
  if (getTopicVersion('orders') !== lastSeenOrderTopicVersion) {
    void refreshSilently(true);
  } else if (wasInactive) {
    void refreshSilently(false);
  }
});

onDeactivated(() => {
  isActiveView = false;
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
});

onUnmounted(() => {
  if (refreshTimer) clearTimeout(refreshTimer);
  if (typeof unsubscribeOrders === 'function') unsubscribeOrders();
  if (typeof unsubscribeSalesOrders === 'function') unsubscribeSalesOrders();
});
</script>
