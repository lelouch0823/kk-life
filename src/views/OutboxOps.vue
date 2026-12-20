<template>
  <div class="contents">
    <PermissionDeniedState
      v-if="errorCode === ErrorCode.FORBIDDEN"
      :title="t('outboxOps.permissionDenied', 'Outbox 运维权限不足')"
      :description="
        error ||
        t(
          'outboxOps.permissionDeniedDesc',
          '当前账号没有 outbox 运维读取权限，请联系管理员分配 audit:read。'
        )
      "
      required-permission="audit:read"
      @retry="fetchEvents"
    />
    <!-- 通用加载失败：与空数据区分并提供重试 -->
    <div v-else-if="!loading && error" class="p-8">
      <EmptyState
        icon="exclamation-triangle"
        tone="danger"
        :title="t('common.error.network_error')"
        :description="error"
      >
        <template #action>
          <AppButton variant="secondary" :text="t('common.action.retry')" @click="fetchEvents" />
        </template>
      </EmptyState>
    </div>

    <ManagementListShell
      v-else
      :title="t('outboxOps.title', 'Outbox 运维')"
      :description="
        t('outboxOps.subtitle', '查看事件消费状态，并对失败 side effect 做 dry-run / replay。')
      "
    >
      <template #filters>
        <div class="grid w-full grid-cols-1 gap-3 sm:grid-cols-3">
          <AppInput
            v-model="filters.eventType"
            size="sm"
            :placeholder="t('outboxOps.filters.eventType', '事件类型')"
          />
          <AppInput
            v-model="filters.consumerName"
            size="sm"
            :placeholder="t('outboxOps.filters.consumerName', '消费者名称')"
          />
          <AppSelect
            v-model="filters.status"
            size="sm"
            :options="statusOptions"
            :placeholder="t('outboxOps.filters.status', '消费状态')"
          />
        </div>
      </template>

      <template #actions>
        <AppButton variant="secondary" :text="t('common.refresh')" @click="fetchEvents" />
      </template>

      <template #summary>
        <div data-testid="outbox-ops-summary" class="space-y-4">
          <StatePanel
            data-testid="outbox-ops-banner"
            variant="toolbar"
            class="border border-(--border-color)/50 bg-(--bg-card)/80"
          >
            <div class="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div class="flex items-start gap-3">
                <div
                  class="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-warning/12 text-warning"
                >
                  <AppIcon name="shield-check" class="size-5" />
                </div>
                <div class="space-y-2">
                  <div class="flex flex-wrap items-center gap-2">
                    <h2 class="text-base font-semibold text-(--text-main)">
                      {{ t('outboxOps.banner.title', '副作用链路工作台') }}
                    </h2>
                    <StatusBadge variant="warning" dot>
                      {{ t('outboxOps.banner.recommended', '建议先 Dry Run') }}
                    </StatusBadge>
                  </div>
                  <p class="max-w-3xl text-sm text-(--text-secondary)">
                    {{
                      t(
                        'outboxOps.banner.description',
                        '这里用于排查 side effect 消费与重放，不改主业务事实。先看健康概览，再筛选事件，最后决定是否执行 replay。'
                      )
                    }}
                  </p>
                </div>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <StatusBadge variant="info" dot>
                  {{ t('outboxOps.banner.scope', '仅处理已落库 outbox 事件') }}
                </StatusBadge>
                <StatusBadge :variant="filteredMetrics.failedJobs ? 'danger' : 'success'" dot>
                  {{
                    filteredMetrics.failedJobs
                      ? t('outboxOps.banner.attention', { count: filteredMetrics.failedJobs })
                      : t('outboxOps.banner.clear', '当前筛选范围无失败消费者')
                  }}
                </StatusBadge>
              </div>
            </div>
          </StatePanel>

          <div class="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <StatePanel variant="panel" class="min-w-0 space-y-4">
              <div class="flex flex-wrap items-start justify-between gap-2 sm:items-center sm:gap-3">
                <div class="min-w-0 flex-1">
                  <p class="text-xs font-semibold tracking-[0.16em] text-(--text-muted) uppercase">
                    {{ t('outboxOps.summary.globalLabel', '全局健康概览') }}
                  </p>
                  <p class="mt-1 text-sm text-(--text-secondary)">
                    {{
                      t(
                        'outboxOps.summary.globalDescription',
                        '基于当前已加载事件集合，判断是否存在积压或失败信号。'
                      )
                    }}
                  </p>
                </div>
                <StatusBadge
                  :variant="
                    healthMetrics.isLoading || healthMetrics.refreshFailed ? 'warning' : 'primary'
                  "
                  outline
                >
                  {{
                    healthMetrics.isLoading
                      ? t('outboxOps.summary.globalUpdating', '全局健康概览更新中')
                      : healthMetrics.refreshFailed
                        ? t('outboxOps.summary.globalStale', '全局健康概览为上一次成功快照')
                        : `${healthMetrics.totalEvents} ${t('outboxOps.summary.eventsUnit', '条事件')}`
                  }}
                </StatusBadge>
              </div>

              <p v-if="healthMetrics.refreshFailed" class="text-sm text-warning">
                {{
                  t(
                    'outboxOps.summary.globalRefreshFailed',
                    '最近一次全局刷新失败，当前展示的是上一次成功快照。'
                  )
                }}
              </p>

              <div class="grid grid-cols-2 gap-3 2xl:grid-cols-4">
                <MetricTile
                  :label="t('outboxOps.summary.totalEvents', '总事件数')"
                  :value="healthMetrics.totalEvents"
                  icon="chart-bar"
                  tone="primary"
                  flat
                />
                <MetricTile
                  :label="t('outboxOps.summary.failedJobs', '失败消费者')"
                  :value="healthMetrics.failedJobs"
                  icon="exclamation-triangle"
                  :tone="healthMetrics.failedJobs ? 'danger' : 'success'"
                  flat
                />
                <MetricTile
                  :label="t('outboxOps.summary.activeJobs', '待处理 / 处理中')"
                  :value="healthMetrics.activeJobs"
                  icon="arrow-path"
                  :tone="healthMetrics.activeJobs ? 'warning' : 'slate'"
                  flat
                />
                <MetricTile
                  :label="t('outboxOps.summary.latestEvent', '最近事件时间')"
                  icon="clock"
                  tone="info"
                  flat
                >
                  <template #value>
                    <span
                      class="block truncate text-sm font-semibold sm:text-base"
                      :title="formatMetricValue(healthMetrics.latestCreatedAt)"
                    >
                      {{ formatMetricValue(healthMetrics.latestCreatedAt) }}
                    </span>
                  </template>
                </MetricTile>
              </div>
            </StatePanel>

            <StatePanel variant="panel" class="min-w-0 space-y-4">
              <div class="flex flex-wrap items-start justify-between gap-2 sm:items-center sm:gap-3">
                <div class="min-w-0 flex-1">
                  <p class="text-xs font-semibold tracking-[0.16em] text-(--text-muted) uppercase">
                    {{ t('outboxOps.summary.focusLabel', '当前筛选结果') }}
                  </p>
                  <p class="mt-1 text-sm text-(--text-secondary)">
                    {{
                      filteredMetrics.hasFilters
                        ? t(
                            'outboxOps.summary.focusDescription',
                            '以下摘要只反映你当前筛中的事件范围。'
                          )
                        : t(
                            'outboxOps.summary.focusDescriptionEmpty',
                            '当前未设置筛选，默认展示全部可访问事件。'
                          )
                    }}
                  </p>
                </div>
                <StatusBadge :variant="filteredMetrics.hasFilters ? 'info' : 'default'" outline>
                  {{
                    filteredMetrics.hasFilters
                      ? t('outboxOps.summary.filteredMode', '已聚焦')
                      : t('outboxOps.summary.unfilteredMode', '全量视图')
                  }}
                </StatusBadge>
              </div>

              <div class="grid grid-cols-2 gap-3 2xl:grid-cols-4">
                <MetricTile
                  :label="t('outboxOps.summary.matchedEvents', '命中事件')"
                  :value="filteredMetrics.totalEvents"
                  icon="eye"
                  tone="primary"
                  flat
                />
                <MetricTile
                  :label="t('outboxOps.summary.focusFailed', '命中范围失败消费者')"
                  :value="filteredMetrics.failedJobs"
                  icon="exclamation-circle"
                  :tone="filteredMetrics.failedJobs ? 'danger' : 'success'"
                  flat
                />
                <MetricTile
                  :label="t('outboxOps.summary.focusActive', '命中范围待处理')"
                  :value="filteredMetrics.activeJobs"
                  icon="bolt"
                  :tone="filteredMetrics.activeJobs ? 'warning' : 'slate'"
                  flat
                />
                <MetricTile
                  :label="t('outboxOps.summary.latestFocus', '范围内最近事件')"
                  icon="clock"
                  tone="info"
                  flat
                >
                  <template #value>
                    <span
                      class="block truncate text-sm font-semibold sm:text-base"
                      :title="formatMetricValue(filteredMetrics.latestCreatedAt)"
                    >
                      {{ formatMetricValue(filteredMetrics.latestCreatedAt) }}
                    </span>
                  </template>
                </MetricTile>
              </div>

              <SummaryStrip flat class="border border-(--border-color)/50 bg-(--bg-muted)/35">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="text-xs font-semibold tracking-[0.12em] text-(--text-muted) uppercase">
                    {{ t('outboxOps.summary.filtersLabel', '当前条件') }}
                  </span>
                  <StatusBadge
                    v-for="token in filteredMetrics.selectedFilters"
                    :key="token"
                    variant="primary"
                    outline
                  >
                    {{ token }}
                  </StatusBadge>
                  <span
                    v-if="!filteredMetrics.selectedFilters.length"
                    class="text-sm text-(--text-secondary)"
                  >
                    {{ t('outboxOps.summary.noFilters', '未设置筛选条件') }}
                  </span>
                </div>
              </SummaryStrip>
            </StatePanel>
          </div>
        </div>
      </template>

      <template #content>
        <div
          data-testid="outbox-workspace"
          class="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1.7fr)_minmax(340px,1fr)]"
        >
          <StatePanel variant="panel" class="min-w-0 space-y-4">
            <div class="flex flex-col gap-2 md:flex-row md:items-end md:justify-between">
              <div class="min-w-0">
                <p class="text-xs font-semibold tracking-[0.16em] text-(--text-muted) uppercase">
                  {{ t('outboxOps.workspace.queueLabel', '事件队列台') }}
                </p>
                <h2 class="mt-1 text-lg font-semibold text-(--text-main)">
                  {{ t('outboxOps.workspace.queueTitle', '按事件和消费者定位异常链路') }}
                </h2>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <StatusBadge variant="info" outline>
                  {{ t('outboxOps.workspace.results', { count: filteredMetrics.totalEvents }) }}
                </StatusBadge>
                <StatusBadge v-if="listMeta.isTruncated" variant="warning" outline>
                  {{ t('outboxOps.workspace.truncated', { limit: listMeta.limit }) }}
                </StatusBadge>
                <StatusBadge :variant="filteredMetrics.failedJobs ? 'danger' : 'success'" outline>
                  {{
                    filteredMetrics.failedJobs
                      ? t('outboxOps.workspace.failedHint', { count: filteredMetrics.failedJobs })
                      : t('outboxOps.workspace.clearHint', '当前范围无失败项')
                  }}
                </StatusBadge>
              </div>
            </div>

            <p v-if="listMeta.isTruncated" class="text-sm text-warning">
              {{ t('outboxOps.workspace.truncatedHint', '更早的事件未展示，请缩小筛选范围后重试。') }}
            </p>

            <OutboxEventTable
              :events="events"
              :loading="loading"
              :selected-event-id="selectedEventId"
              @select="handleSelectEvent"
            />
          </StatePanel>

          <OutboxReplayPanel
            class="min-w-0 xl:sticky xl:top-4 xl:self-start"
            :event="displayedEventDetail"
            :detail-loading="detailLoading"
            :replay-loading="replayLoading"
            :dry-run-loading="dryRunLoading"
            :execute-loading="executeLoading"
            :can-execute="canExecuteReplay"
            :last-replay-result="lastReplayResult"
            @refresh="handleRefreshDetail"
            @dry-run="handleDryRun"
            @execute="handleExecute"
          />
        </div>
      </template>
    </ManagementListShell>

    <!-- 执行 Replay 确认（位于单根内部，保持异步 loading 直至完成） -->
    <ConfirmDialog
      v-model="showExecuteReplayConfirm"
      type="warning"
      :title="t('outboxOps.replay.execute', '执行 Replay')"
      :message="
        t(
          'outboxOps.replay.executeConfirm',
          '确定要执行 Replay 吗？该操作会重新投递事件并产生真实副作用。'
        )
      "
      :confirm-text="t('outboxOps.replay.execute', '执行 Replay')"
      :cancel-text="t('common.cancel')"
      :loading="executeLoading"
      @confirm="confirmExecuteReplay"
    />
  </div>
</template>

<script setup>
import { computed, onUnmounted, reactive, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAccessControl } from '@/composables/useAccessControl';
import { useOutboxOps } from '@/composables/useOutboxOps';
import { useKeepAliveRefresh } from '@/composables/useAsyncView';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import StatePanel from '@/design-system/composed/StatePanel.vue';
import SummaryStrip from '@/design-system/composed/SummaryStrip.vue';
import MetricTile from '@/design-system/composed/MetricTile.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppSelect from '@/components/ui/Select.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import OutboxEventTable from '@/components/outbox/OutboxEventTable.vue';
import OutboxReplayPanel from '@/components/outbox/OutboxReplayPanel.vue';
import { buildOutboxOpsMetrics } from '@/components/outbox/outboxOpsSummary';
import { ErrorCode } from '@/utils/error-codes';
import EmptyState from '@/components/ui/EmptyState.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import { formatConsumerStatus } from '@/utils/event-display';
import { formatDate } from '@/utils/formatters';

const { t } = useI18n();
const { hasPermission } = useAccessControl();
const canExecuteReplay = computed(() => hasPermission('admin:full'));
// 保持 healthOps 在前、主 queueOps 在后的实例化顺序（与单元测试契约一致）
const healthOps = useOutboxOps();
const queueOps = useOutboxOps();
const {
  events,
  loading,
  error,
  errorCode,
  eventDetail,
  listMeta,
  detailLoading,
  replayLoading,
  lastReplayResult,
  loadEvents,
  loadEventDetail,
  dryRunReplay,
  executeReplay,
  clearReplayResult,
} = queueOps;
const dryRunLoading = queueOps.dryRunLoading ?? replayLoading;
const executeLoading = queueOps.executeLoading ?? replayLoading;
const { loadEvents: loadHealthEvents } = healthOps;

const filters = reactive({
  eventType: '',
  consumerName: '',
  status: '',
});
const selectedEventId = ref('');
const displayedEventDetail = ref(null);
const globalHealthEvents = ref([]);
const healthLoading = ref(false);
const healthLoaded = ref(false);
const healthRefreshFailed = ref(false);
let latestDetailSelectionId = 0;

const statusOptions = computed(() => [
  { value: '', label: t('outboxOps.filters.allStatuses', '全部状态') },
  { value: 'pending', label: formatConsumerStatus('pending') },
  { value: 'processing', label: formatConsumerStatus('processing') },
  { value: 'published', label: formatConsumerStatus('published') },
  { value: 'failed', label: formatConsumerStatus('failed') },
  { value: 'skipped', label: formatConsumerStatus('skipped') },
]);
const hasActiveFilters = computed(() =>
  Boolean(filters.eventType || filters.consumerName || filters.status)
);

let filterDebounceTimer = null;
const clearFilterTimer = () => {
  if (filterDebounceTimer) {
    clearTimeout(filterDebounceTimer);
    filterDebounceTimer = null;
  }
};

watch(
  () => [filters.eventType, filters.consumerName],
  () => {
    clearFilterTimer();
    filterDebounceTimer = setTimeout(() => {
      filterDebounceTimer = null;
      fetchEvents();
    }, 300);
  }
);
watch(
  () => filters.status,
  () => {
    clearFilterTimer();
    fetchEvents();
  }
);

onUnmounted(() => {
  clearFilterTimer();
});

const healthMetrics = computed(() =>
  buildOutboxOpsMetrics(
    globalHealthEvents.value,
    {},
    {
      isLoading: healthLoading.value,
      isStale:
        healthLoaded.value &&
        hasActiveFilters.value &&
        (healthLoading.value || healthRefreshFailed.value),
      refreshFailed: healthRefreshFailed.value,
    }
  )
);
const filteredMetrics = computed(() =>
  buildOutboxOpsMetrics(events.value, filters, { displayFilters: true })
);

async function refreshGlobalHealthEvents() {
  healthLoading.value = true;

  try {
    const ok = await loadHealthEvents({});
    if (ok) {
      globalHealthEvents.value = [...healthOps.events.value];
      healthLoaded.value = true;
      healthRefreshFailed.value = false;
    } else if (healthLoaded.value) {
      healthRefreshFailed.value = true;
    }
  } catch {
    if (healthLoaded.value) {
      healthRefreshFailed.value = true;
    }
  } finally {
    healthLoading.value = false;
  }
}

async function fetchEvents({ preserveReplayResult = false } = {}) {
  if (!preserveReplayResult) {
    clearReplayResult();
  }
  if (hasActiveFilters.value) {
    const ok = await loadEvents(filters);
    // 主列表 403/失败时不继续发全局健康请求，避免级联报错
    if (ok) {
      void refreshGlobalHealthEvents();
    }
  } else {
    const ok = await loadEvents({});
    if (ok) {
      globalHealthEvents.value = [...events.value];
      healthLoaded.value = true;
      healthLoading.value = false;
      healthRefreshFailed.value = false;
    }
  }

  if (selectedEventId.value && !events.value.some((event) => event.id === selectedEventId.value)) {
    selectedEventId.value = '';
    displayedEventDetail.value = null;
    eventDetail.value = null;
  }
}

async function handleSelectEvent(event) {
  clearReplayResult();
  const nextEventId = event?.id || '';
  const requestId = ++latestDetailSelectionId;
  selectedEventId.value = nextEventId;
  displayedEventDetail.value = null;

  if (!nextEventId) {
    eventDetail.value = null;
    return;
  }

  const detail = await loadEventDetail(nextEventId);
  if (requestId !== latestDetailSelectionId || selectedEventId.value !== nextEventId) {
    return;
  }

  if (detail?.id === nextEventId) {
    displayedEventDetail.value = detail;
  }
}

async function handleRefreshDetail(eventId) {
  if (!eventId) return;
  const requestId = ++latestDetailSelectionId;
  const detail = await loadEventDetail(eventId);
  if (requestId !== latestDetailSelectionId || selectedEventId.value !== eventId) {
    return;
  }

  if (detail?.id === eventId) {
    displayedEventDetail.value = detail;
  }
}

async function handleDryRun(payload) {
  await dryRunReplay(payload);
}

const showExecuteReplayConfirm = ref(false);
let pendingReplayPayload = null;

async function handleExecute(payload) {
  if (!canExecuteReplay.value) return;
  pendingReplayPayload = payload;
  showExecuteReplayConfirm.value = true;
}

async function confirmExecuteReplay() {
  if (!canExecuteReplay.value || replayLoading.value || !pendingReplayPayload) return;
  const payload = pendingReplayPayload;
  try {
    const result = await executeReplay(payload);
    showExecuteReplayConfirm.value = false;
    pendingReplayPayload = null;
    if (result) {
      if (selectedEventId.value) {
        await handleRefreshDetail(selectedEventId.value);
      }
      await fetchEvents({ preserveReplayResult: true });
    }
  } finally {
    showExecuteReplayConfirm.value = false;
    pendingReplayPayload = null;
  }
}

function formatMetricValue(value) {
  if (!value) return '-';

  try {
    return formatDate(value);
  } catch {
    return String(value);
  }
}

useKeepAliveRefresh({
  topics: ['outbox'],
  alwaysRefreshOnActivate: true,
  load: () => {
    void fetchEvents();
  },
  onDeactivate: () => {
    clearFilterTimer();
  },
});
</script>
