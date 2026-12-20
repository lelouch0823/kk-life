<template>
  <div class="contents">
    <PermissionDeniedState
      v-if="errorCode === ErrorCode.FORBIDDEN"
      :title="t('auditLogs.permissionDenied')"
      :description="error || t('auditLogs.permissionDeniedDesc')"
      required-permission="audit:read"
      @retry="fetchLogs"
    />
    <div
      v-else-if="error && errorCode === ErrorCode.UNAUTHORIZED"
      class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-8"
    >
      <PermissionDeniedState
        :title="t('auditLogs.loadFailed')"
        :description="t('auditLogs.sessionExpired')"
        :reason="error"
        @retry="fetchLogs"
      />
    </div>
    <div v-else-if="error" class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-8">
      <EmptyState
        tone="danger"
        :title="t('auditLogs.loadFailed')"
        :description="error || t('auditLogs.loadFailedDesc')"
      >
        <template #action>
          <AppButton variant="primary" :text="t('common.retry', '重试')" @click="fetchLogs" />
        </template>
      </EmptyState>
    </div>

    <ManagementListShell v-else :title="t('auditLogs.title')" description="">
      <template #filters>
        <div class="grid w-full grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <AppSelect
            v-model="filterAction"
            :options="actionOptions"
            :placeholder="t('auditLogs.allActions')"
            size="sm"
          />
          <AppSelect
            v-model="filterResult"
            :options="resultOptions"
            :placeholder="t('auditLogs.allResults')"
            size="sm"
          />
          <AppSelect
            v-model="filterSeverity"
            :options="severityOptions"
            :placeholder="t('auditLogs.allSeverities')"
            size="sm"
          />
          <AppInput v-model="filterActor" :placeholder="t('auditLogs.userId')" size="sm" />
        </div>
      </template>
      <template #actions>
        <div class="flex items-center gap-2">
          <AppButton
            v-if="hasActiveFilters"
            variant="ghost"
            :text="t('common.clearSearch', '重置筛选')"
            @click="clearFilters"
          />
          <AppButton variant="secondary" :text="t('common.refresh')" @click="fetchLogs" />
        </div>
      </template>
      <template #content>
        <!-- 桌面端表格视图 (md+) -->
        <div class="hidden md:block">
          <AppTable
            :columns="columns"
            :data="logs"
            :loading="loading"
            :aria-label="t('auditLogs.title')"
            :empty-text="t('auditLogs.empty')"
            clickable
            no-border
            @row-click="openDetailModal"
          >
            <template #cell-created_at="{ value }">
              <span class="text-xs whitespace-nowrap text-(--text-secondary)">{{
                formatDate(value)
              }}</span>
            </template>

            <template #cell-actor_display="{ value, row }">
              <div class="min-w-0">
                <div class="truncate font-medium text-(--text-main)" :title="value">{{ value }}</div>
                <div class="text-xs text-(--text-muted)">
                  {{ formatAuditActorType(row.actor_type) }}
                </div>
              </div>
            </template>

            <template #cell-action="{ row }">
              <StatusBadge :variant="actionBadgeVariant(row.action)" :title="row.action">
                {{ row.action_display }}
              </StatusBadge>
            </template>

            <template #cell-result="{ value }">
              <StatusBadge :variant="resultBadgeVariant(value)">
                {{ formatAuditResult(value) }}
              </StatusBadge>
            </template>

            <template #cell-severity="{ value }">
              <StatusBadge :variant="severityBadgeVariant(value)">
                {{ formatAuditSeverity(value) }}
              </StatusBadge>
            </template>

            <template #cell-target="{ row }">
              <div
                class="max-w-[180px] truncate text-xs text-(--text-secondary)"
                :title="row.target_display"
              >
                {{ row.target_display }}
              </div>
            </template>

            <template #cell-summary_display="{ value }">
              <div class="line-clamp-2 max-w-[260px] text-sm text-(--text-main)" :title="value">
                {{ value }}
              </div>
            </template>

            <template #cell-details="{ row }">
              <div
                class="max-w-[220px] truncate text-xs text-(--text-muted)"
                :title="row.details_display"
              >
                {{ row.details_display }}
              </div>
            </template>

            <template #footer>
              <div v-if="pagination.totalPages > 1" class="flex items-center justify-between gap-3">
                <span class="text-sm text-(--text-secondary)">
                  {{
                    t('auditLogs.pagination', { page: pagination.page, total: pagination.totalPages })
                  }}
                </span>
                <div class="flex gap-2">
                  <AppButton
                    variant="secondary"
                    size="sm"
                    :text="t('common.prev')"
                    :disabled="pagination.page <= 1"
                    @click="goPage(pagination.page - 1)"
                  />
                  <AppButton
                    variant="secondary"
                    size="sm"
                    :text="t('common.next')"
                    :disabled="pagination.page >= pagination.totalPages"
                    @click="goPage(pagination.page + 1)"
                  />
                </div>
              </div>
            </template>
          </AppTable>
        </div>

        <!-- 移动端紧凑卡片列表 (<md) -->
        <div class="space-y-3 md:hidden">
          <div
            v-if="loading && logs.length === 0"
            class="py-10 text-center text-sm text-(--text-muted)"
          >
            {{ t('common.loading') }}
          </div>
          <div v-else-if="logs.length === 0" class="py-10 text-center text-sm text-(--text-muted)">
            {{ t('auditLogs.empty') }}
          </div>
          <template v-else>
            <article
              v-for="row in logs"
              :key="row.id || `${row.created_at}-${row.action}`"
              role="button"
              tabindex="0"
              class="cursor-pointer space-y-2 rounded-xl border border-(--border-color)/70 bg-(--bg-muted)/25 p-3.5 transition-colors hover:border-(--border-hover)"
              @click="openDetailModal(row)"
              @keydown.enter.prevent="openDetailModal(row)"
              @keydown.space.prevent="openDetailModal(row)"
            >
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="min-w-0">
                  <span class="font-medium text-(--text-main)">{{ row.actor_display }}</span>
                  <span class="ml-1.5 text-xs text-(--text-muted)">{{
                    formatAuditActorType(row.actor_type)
                  }}</span>
                </div>
                <span class="font-mono text-xs whitespace-nowrap text-(--text-muted) tabular-nums">
                  {{ formatDate(row.created_at) }}
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-1.5">
                <StatusBadge :variant="actionBadgeVariant(row.action)" :title="row.action">
                  {{ row.action_display }}
                </StatusBadge>
                <StatusBadge :variant="resultBadgeVariant(row.result)">
                  {{ formatAuditResult(row.result) }}
                </StatusBadge>
                <StatusBadge :variant="severityBadgeVariant(row.severity)">
                  {{ formatAuditSeverity(row.severity) }}
                </StatusBadge>
              </div>
              <p v-if="row.summary_display" class="line-clamp-2 text-sm text-(--text-main)">
                {{ row.summary_display }}
              </p>
              <p
                v-if="row.target_display"
                class="truncate font-mono text-xs text-(--text-secondary)"
                :title="row.target_display"
              >
                {{ row.target_display }}
              </p>
              <p
                v-if="row.details_display && row.details_display !== '-'"
                class="truncate text-xs text-(--text-muted)"
                :title="row.details_display"
              >
                {{ row.details_display }}
              </p>
            </article>

            <div
              v-if="pagination.totalPages > 1"
              class="flex items-center justify-between gap-2 border-t border-(--border-color)/60 pt-3"
            >
              <span class="text-xs text-(--text-secondary)">
                {{
                  t('auditLogs.pagination', { page: pagination.page, total: pagination.totalPages })
                }}
              </span>
              <div class="flex gap-2">
                <AppButton
                  variant="secondary"
                  size="sm"
                  :text="t('common.prev')"
                  :disabled="pagination.page <= 1"
                  @click="goPage(pagination.page - 1)"
                />
                <AppButton
                  variant="secondary"
                  size="sm"
                  :text="t('common.next')"
                  :disabled="pagination.page >= pagination.totalPages"
                  @click="goPage(pagination.page + 1)"
                />
              </div>
            </div>
          </template>
        </div>
      </template>
    </ManagementListShell>

    <!-- 审计详情弹窗：完整查看被截断的变更明细与上下文元数据 -->
    <Modal
      v-model="detailModalOpen"
      :title="selectedLog ? `${selectedLog.action_display} · ${t('auditLogs.details')}` : t('auditLogs.details')"
      size="lg"
    >
      <div v-if="selectedLog" class="space-y-4 text-sm">
        <dl class="grid grid-cols-1 gap-3 rounded-xl border border-(--border-color) bg-(--bg-muted)/40 p-4 sm:grid-cols-2">
          <div>
            <dt class="text-xs text-(--text-muted)">{{ t('auditLogs.time') }}</dt>
            <dd class="mt-0.5 font-mono text-xs text-(--text-main)">
              {{ formatDate(selectedLog.created_at) }}
            </dd>
          </div>
          <div>
            <dt class="text-xs text-(--text-muted)">{{ t('auditLogs.user') }}</dt>
            <dd class="mt-0.5 text-(--text-main)">
              {{ selectedLog.actor_display }} ({{ formatAuditActorType(selectedLog.actor_type) }})
            </dd>
          </div>
          <div>
            <dt class="text-xs text-(--text-muted)">{{ t('auditLogs.action') }}</dt>
            <dd class="mt-0.5 flex flex-wrap items-center gap-1.5">
              <StatusBadge :variant="actionBadgeVariant(selectedLog.action)">
                {{ selectedLog.action_display }}
              </StatusBadge>
              <code class="text-xs text-(--text-muted)">{{ selectedLog.action }}</code>
            </dd>
          </div>
          <div>
            <dt class="text-xs text-(--text-muted)">
              {{ t('auditLogs.result') }} / {{ t('auditLogs.severity') }}
            </dt>
            <dd class="mt-0.5 flex flex-wrap items-center gap-1.5">
              <StatusBadge :variant="resultBadgeVariant(selectedLog.result)">
                {{ formatAuditResult(selectedLog.result) }}
              </StatusBadge>
              <StatusBadge :variant="severityBadgeVariant(selectedLog.severity)">
                {{ formatAuditSeverity(selectedLog.severity) }}
              </StatusBadge>
            </dd>
          </div>
          <div class="sm:col-span-2">
            <dt class="text-xs text-(--text-muted)">{{ t('auditLogs.target') }}</dt>
            <dd class="mt-0.5 font-mono text-xs break-all text-(--text-main)">
              {{ selectedLog.target_display }}
            </dd>
          </div>
          <div class="sm:col-span-2">
            <dt class="text-xs text-(--text-muted)">{{ t('auditLogs.summary') }}</dt>
            <dd class="mt-0.5 whitespace-pre-wrap text-(--text-main)">
              {{ selectedLog.summary_display }}
            </dd>
          </div>
          <div v-if="selectedLog.ip_address">
            <dt class="text-xs text-(--text-muted)">IP</dt>
            <dd class="mt-0.5 font-mono text-xs text-(--text-main)">
              {{ selectedLog.ip_address }}
            </dd>
          </div>
          <div v-if="selectedLog.trace_id || selectedLog.request_id">
            <dt class="text-xs text-(--text-muted)">Trace / Request ID</dt>
            <dd class="mt-0.5 font-mono text-xs break-all text-(--text-main)">
              {{ selectedLog.trace_id || selectedLog.request_id }}
            </dd>
          </div>
        </dl>

        <div v-if="selectedLog.changes_display" class="space-y-1.5">
          <h4 class="text-xs font-semibold tracking-wider text-(--text-muted) uppercase">
            Changes
          </h4>
          <pre
            class="max-h-60 overflow-auto rounded-xl border border-(--border-color) bg-(--bg-muted) p-3 font-mono text-xs whitespace-pre-wrap break-all text-(--text-main)"
            >{{ formatJsonBlock(selectedLog.changes_display) }}</pre
          >
        </div>

        <div v-if="selectedLog.metadata_display" class="space-y-1.5">
          <h4 class="text-xs font-semibold tracking-wider text-(--text-muted) uppercase">
            Metadata
          </h4>
          <pre
            class="max-h-60 overflow-auto rounded-xl border border-(--border-color) bg-(--bg-muted) p-3 font-mono text-xs whitespace-pre-wrap break-all text-(--text-main)"
            >{{ formatJsonBlock(selectedLog.metadata_display) }}</pre
          >
        </div>
      </div>
      <template #footer>
        <AppButton variant="secondary" size="sm" @click="detailModalOpen = false">
          {{ t('common.close', '关闭') }}
        </AppButton>
      </template>
    </Modal>
  </div>
</template>

<script setup>
import { ref, computed, onUnmounted, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { useKeepAliveRefresh } from '@/composables/useAsyncView';
import AppButton from '@/components/ui/AppButton.vue';
import AppTable from '@/components/ui/AppTable.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppSelect from '@/components/ui/Select.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import Modal from '@/components/ui/Modal.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import {
  formatAuditAction,
  formatAuditActorType,
  formatAuditResult,
  formatAuditSeverity,
  normalizeAuditRow,
} from '@/utils/audit-log';
import { formatDate } from '@/utils/formatters';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { ErrorCode } from '@/utils/error-codes';

const { t } = useI18n();
const { authFetch } = useAuth();

const logs = ref([]);
const loading = ref(false);
const error = ref('');
const errorCode = ref(null);
const filterAction = ref('');
const filterResult = ref('');
const filterSeverity = ref('');
const filterActor = ref('');
const availableActions = ref([]);
const pagination = ref({ page: 1, pageSize: 50, total: 0, totalPages: 1 });

const selectedLog = ref(null);
const detailModalOpen = ref(false);

let fetchSeq = 0;

const hasActiveFilters = computed(() =>
  Boolean(filterAction.value || filterResult.value || filterSeverity.value || filterActor.value)
);

const actionOptions = computed(() => [
  { value: '', label: t('auditLogs.allActions') },
  ...availableActions.value.map((action) => ({ value: action, label: formatAuditAction(action) })),
]);
const resultOptions = computed(() => [
  { value: '', label: t('auditLogs.allResults') },
  { value: 'success', label: t('auditLogs.resultSuccess') },
  { value: 'denied', label: t('auditLogs.resultDenied') },
  { value: 'failed', label: t('auditLogs.resultFailed') },
]);
const severityOptions = computed(() => [
  { value: '', label: t('auditLogs.allSeverities') },
  { value: 'normal', label: t('auditLogs.severityNormal') },
  { value: 'high', label: t('auditLogs.severityHigh') },
  { value: 'critical', label: t('auditLogs.severityCritical') },
]);

const columns = computed(() => [
  { key: 'created_at', label: t('auditLogs.time'), kind: 'datetime', minWidth: '132px' },
  { key: 'actor_display', label: t('auditLogs.user'), minWidth: '124px' },
  { key: 'action', label: t('auditLogs.action'), kind: 'status', minWidth: '136px' },
  { key: 'result', label: t('auditLogs.result'), kind: 'status', minWidth: '88px' },
  { key: 'severity', label: t('auditLogs.severity'), kind: 'status', minWidth: '84px' },
  { key: 'target', label: t('auditLogs.target'), minWidth: '160px' },
  { key: 'summary_display', label: t('auditLogs.summary'), minWidth: '200px' },
  { key: 'details', label: t('auditLogs.details'), minWidth: '180px' },
]);

const actionBadgeVariant = (action) => {
  if (action?.includes('delete')) return 'danger';
  if (action?.includes('create')) return 'success';
  return 'primary';
};

const resultBadgeVariant = (result) => {
  if (result === 'failed') return 'danger';
  if (result === 'denied') return 'warning';
  return 'success';
};

const severityBadgeVariant = (severity) => {
  if (severity === 'critical') return 'danger';
  if (severity === 'high') return 'warning';
  return 'primary';
};

const openDetailModal = (row) => {
  if (!row) return;
  selectedLog.value = row;
  detailModalOpen.value = true;
};

const formatJsonBlock = (obj) => {
  try {
    return JSON.stringify(obj, null, 2);
  } catch {
    return String(obj);
  }
};

const fetchLogs = async () => {
  const seq = ++fetchSeq;
  loading.value = true;
  error.value = '';
  errorCode.value = null;
  try {
    const params = new URLSearchParams({
      page: String(pagination.value.page),
      pageSize: String(pagination.value.pageSize),
    });
    if (filterAction.value) params.set('action', filterAction.value);
    if (filterResult.value) params.set('result', filterResult.value);
    if (filterSeverity.value) params.set('severity', filterSeverity.value);
    if (filterActor.value) params.set('actorId', filterActor.value);

    const res = await authFetch(`/api/manage/audit-logs?${params}`);
    const json = await res.json();
    if (seq !== fetchSeq) return;
    if (json.success) {
      logs.value = (json.data || []).map((row) => normalizeAuditRow(row));
      pagination.value = {
        ...pagination.value,
        ...(json.pagination && typeof json.pagination === 'object' ? json.pagination : {}),
      };
      return;
    }
    error.value = json.error || json.message || t('common.loadFailed');
  } catch (err) {
    if (seq !== fetchSeq) return;
    const code = classifyError(err);
    errorCode.value = code;
    error.value = extractErrorMessage(err, t('common.loadFailed'));
    console.error('[AuditLogs] fetch error', err);
  } finally {
    if (seq === fetchSeq) {
      loading.value = false;
    }
  }
};

const fetchActions = async () => {
  try {
    const res = await authFetch('/api/manage/audit-logs/actions');
    const json = await res.json();
    if (json.success && Array.isArray(json.data)) availableActions.value = json.data;
  } catch (err) {
    const status = Number(err?.status || 0);
    if (status === 401 || status === 403) {
      availableActions.value = [];
      return;
    }
    console.warn('[AuditLogs] fetch actions failed', err);
  }
};

const clearFilters = () => {
  if (actorFilterTimer) {
    clearTimeout(actorFilterTimer);
    actorFilterTimer = null;
  }
  suppressFilterWatchers = true;
  filterAction.value = '';
  filterResult.value = '';
  filterSeverity.value = '';
  filterActor.value = '';
  pagination.value.page = 1;
  suppressFilterWatchers = false;
  fetchLogs();
};

const goPage = (p) => {
  pagination.value.page = p;
  fetchLogs();
};

let suppressFilterWatchers = false;

watch([filterAction, filterResult, filterSeverity], () => {
  if (suppressFilterWatchers) return;
  pagination.value.page = 1;
  fetchLogs();
});

let actorFilterTimer = null;
const clearActorTimer = () => {
  if (actorFilterTimer) {
    clearTimeout(actorFilterTimer);
    actorFilterTimer = null;
  }
};

watch(filterActor, () => {
  if (suppressFilterWatchers) return;
  clearActorTimer();
  actorFilterTimer = setTimeout(() => {
    actorFilterTimer = null;
    pagination.value.page = 1;
    fetchLogs();
  }, 300);
});

useKeepAliveRefresh({
  topics: ['audit'],
  alwaysRefreshOnActivate: true,
  load: (isInitial) => {
    fetchLogs();
    if (isInitial || availableActions.value.length === 0) {
      fetchActions();
    }
  },
  onDeactivate: () => {
    clearActorTimer();
  },
});

onUnmounted(() => {
  clearActorTimer();
});
</script>
