<template>
  <ManagementListShell :title="t('erpSync.title')" :description="t('erpSync.connections')">
    <template #actions>
      <AppButton
        v-if="loadErrorCode !== ErrorCode.FORBIDDEN"
        variant="primary"
        @click="openCreateModal"
      >
        <template #icon-left>
          <AppIcon name="plus" class="size-4" />
        </template>
        {{ t('erpSync.addConnection') }}
      </AppButton>
    </template>

    <template #content>
      <!-- 权限不足状态（ERP 同步仅限管理员 admin:full） -->
      <PermissionDeniedState
        v-if="loadErrorCode === ErrorCode.FORBIDDEN"
        :title="t('erpSync.permissionDenied', '无权访问 ERP 同步')"
        :description="loadError || t('erpSync.permissionDeniedDesc', '该功能仅对系统管理员开放')"
        required-permission="admin:full"
        @retry="loadConnections"
      />

      <!-- 加载状态 -->
      <div v-else-if="loading" class="space-y-4">
        <Skeleton v-for="i in 3" :key="i" class="h-28 rounded-2xl" />
      </div>

      <!-- 加载失败：错误态 + 重试，不与空状态混淆 -->
      <div v-else-if="loadError" class="py-8">
        <EmptyState
          icon="cloud-arrow-up"
          :title="t('common.error.network_error')"
          :description="loadError"
        >
          <template #action>
            <AppButton variant="secondary" :text="t('common.action.retry')" @click="loadConnections" />
          </template>
        </EmptyState>
      </div>

      <!-- 空状态 -->
      <div v-else-if="connections.length === 0" class="py-8">
        <EmptyState
          icon="cloud-arrow-up"
          :title="t('erpSync.empty')"
        />
      </div>

      <!-- 连接列表 -->
      <div v-else class="space-y-4">
        <div
          v-for="conn in connections"
          :key="conn.id"
          class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4"
        >
          <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <h3 class="text-sm font-medium text-(--text-main)">{{ conn.name }}</h3>
                <StatusBadge :variant="conn.enabled ? 'success' : 'neutral'" :outline="!conn.enabled">
                  {{ conn.enabled ? t('erpSync.enabled') : t('erpSync.disabled') }}
                </StatusBadge>
                <span class="rounded bg-(--bg-hover) px-1.5 py-0.5 text-xs whitespace-nowrap text-(--text-muted)">
                  {{ translatedLabel('erpSync.adapter', conn.adapterType) }}
                </span>
                <span class="rounded bg-(--bg-hover) px-1.5 py-0.5 text-xs whitespace-nowrap text-(--text-muted)">
                  {{ translatedLabel('erpSync.direction', conn.syncDirection) }}
                </span>
              </div>
              <p class="mt-1 truncate text-xs text-(--text-muted)">{{ conn.baseUrl }}</p>
              <div class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-(--text-muted)">
                <span v-if="conn.lastSyncAt">
                  {{ t('erpSync.lastSyncAt') }}: {{ formatDate(conn.lastSyncAt) }}
                </span>
                <span v-if="conn.lastSyncStatus" :class="syncStatusClass(conn.lastSyncStatus)">
                  {{ translatedLabel('erpSync.syncStatus', conn.lastSyncStatus) }}
                </span>
                <span v-if="conn.lastError" class="text-danger" :title="conn.lastError">
                  {{ t('erpSync.lastError') }}: {{ conn.lastError.slice(0, 60) }}
                </span>
              </div>
            </div>
            <div class="flex flex-wrap shrink-0 items-center gap-2">
              <AppButton
                variant="outline"
                size="sm"
                :disabled="syncingId !== null"
                @click="testConnection(conn.id)"
              >
                <template #icon-left>
                  <AppIcon
                    :name="syncingId === conn.id ? 'spinner' : 'signal'"
                    :class="['size-4', { 'animate-spin': syncingId === conn.id }]"
                  />
                </template>
                {{ t('erpSync.actions.test') }}
              </AppButton>
              <SyncRingButton
                variant="surface"
                size="sm"
                :syncing="syncingId === conn.id"
                :disabled="syncingId !== null && syncingId !== conn.id"
                :label="t('erpSync.actions.sync')"
                @click="triggerSync(conn.id)"
              />
              <AppButton
                variant="outline"
                size="sm"
                :aria-label="t('erpSync.actions.edit')"
                @click="openEditModal(conn)"
              >
                <template #icon-left>
                  <AppIcon name="pencil" class="size-4" />
                </template>
              </AppButton>
              <AppButton
                variant="outline"
                size="sm"
                :aria-label="t('erpSync.actions.viewLogs')"
                @click="viewLogs(conn.id)"
              >
                <template #icon-left>
                  <AppIcon name="document-text" class="size-4" />
                </template>
              </AppButton>
              <AppButton
                variant="outline"
                size="sm"
                class="text-danger"
                :aria-label="t('erpSync.actions.delete')"
                @click="deleteConnection(conn.id)"
              >
                <template #icon-left>
                  <AppIcon name="trash" class="size-4" />
                </template>
              </AppButton>
            </div>
          </div>

          <!-- 同步统计 -->
          <div v-if="stats[conn.id]" class="mt-3 flex gap-4 border-t border-(--border-color) pt-3">
            <div class="text-xs">
              <span class="text-(--text-muted)">{{ t('erpSync.stats.total') }}:</span>
              <span class="ml-1 font-medium text-(--text-main)">{{ stats[conn.id].total }}</span>
            </div>
            <div class="text-xs">
              <span class="text-success">{{ t('erpSync.stats.success') }}:</span>
              <span class="ml-1 font-medium">{{ stats[conn.id].success }}</span>
            </div>
            <div class="text-xs">
              <span class="text-danger">{{ t('erpSync.stats.failed') }}:</span>
              <span class="ml-1 font-medium">{{ stats[conn.id].failed }}</span>
            </div>
            <div class="text-xs">
              <span class="text-warning">{{ t('erpSync.stats.pending') }}:</span>
              <span class="ml-1 font-medium">{{ stats[conn.id].pending }}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 同步日志弹窗 -->
      <Modal v-model="showLogsModal" :title="t('erpSync.logs.title')" size="3xl">
        <div v-if="logsLoading" class="flex items-center justify-center py-8 text-sm text-(--text-muted)">
          <AppIcon name="spinner" class="mr-2 size-4 animate-spin" />
          {{ t('common.loading', '加载中...') }}
        </div>
        <div v-else-if="logs.length > 0" class="overflow-x-auto">
          <table class="w-full min-w-[640px] text-sm">
            <thead>
              <tr class="border-b border-(--border-color) text-left text-xs text-(--text-muted)">
                <th class="pb-2 pr-3">{{ t('erpSync.logs.entityType') }}</th>
                <th class="pb-2 pr-3">{{ t('erpSync.logs.direction') }}</th>
                <th class="pb-2 pr-3">{{ t('erpSync.logs.action') }}</th>
                <th class="pb-2 pr-3">{{ t('erpSync.logs.status') }}</th>
                <th class="pb-2 pr-3">{{ t('erpSync.logs.entityId') }}</th>
                <th class="pb-2 pr-3">{{ t('erpSync.logs.error') }}</th>
                <th class="pb-2">{{ t('erpSync.logs.createdAt') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="log in logs"
                :key="log.id"
                class="border-b border-(--border-color) last:border-0"
              >
                <td class="py-2 pr-3 whitespace-nowrap">{{ translatedLabel('erpSync.entity', log.entityType) }}</td>
                <td class="py-2 pr-3 whitespace-nowrap">
                  {{ translatedLabel('erpSync.direction', log.direction) }}
                </td>
                <td class="py-2 pr-3 whitespace-nowrap">{{ translatedLabel('erpSync.action', log.action) }}</td>
                <td class="py-2 pr-3 whitespace-nowrap">
                  <span :class="logStatusClass(log.status)">
                    {{ translatedLabel('erpSync.logStatus', log.status) }}
                  </span>
                </td>
                <td class="py-2 pr-3 font-mono text-xs">{{ log.entityId || '-' }}</td>
                <td class="py-2 pr-3 text-xs text-danger">{{ log.errorMessage || '-' }}</td>
                <td class="py-2 text-xs whitespace-nowrap text-(--text-muted)">{{ formatDate(log.createdAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="py-8 text-center text-(--text-muted)">
          {{ t('erpSync.logs.noData') }}
        </div>
      </Modal>

      <!-- 创建/编辑连接弹窗 -->
      <Modal
        v-model="showFormModal"
        :title="editingConnection ? t('erpSync.editConnection') : t('erpSync.addConnection')"
        size="lg"
        :closable="!saving"
        :close-on-backdrop="!saving"
      >
        <div class="space-y-4">
          <div>
            <label class="mb-1 block text-xs font-medium text-(--text-muted)">{{
              t('erpSync.name')
            }}</label>
            <AppInput
              v-model="form.name"
              type="text"
              :placeholder="t('erpSync.form.namePlaceholder')"
              size="sm"
            />
          </div>
          <div>
            <label class="mb-1 block text-xs font-medium text-(--text-muted)">{{
              t('erpSync.adapterType')
            }}</label>
            <Select
              v-model="form.adapterType"
              data-testid="erp-sync-adapter-select"
              :options="adapterTypeOptions"
              size="sm"
            />
          </div>
          <div>
            <label class="mb-1 block text-xs font-medium text-(--text-muted)">{{
              t('erpSync.baseUrl')
            }}</label>
            <AppInput
              v-model="form.baseUrl"
              type="url"
              :placeholder="t('erpSync.form.baseUrlPlaceholder')"
              size="sm"
            />
          </div>
          <div>
            <label class="mb-1 block text-xs font-medium text-(--text-muted)">{{
              t('erpSync.authType')
            }}</label>
            <Select
              v-model="form.authType"
              data-testid="erp-sync-auth-select"
              :options="authTypeOptions"
              size="sm"
            />
          </div>
          <div v-if="form.authType === 'api_key'">
            <label class="mb-1 block text-xs font-medium text-(--text-muted)">API Key</label>
            <AppInput
              v-model="form.credentials.apiKey"
              type="password"
              :placeholder="t('erpSync.form.apiKeyPlaceholder')"
              size="sm"
            />
          </div>
          <div v-if="form.authType === 'basic'" class="grid grid-cols-2 gap-3">
            <div>
              <label class="mb-1 block text-xs font-medium text-(--text-muted)">{{
                t('erpSync.form.usernamePlaceholder')
              }}</label>
              <AppInput v-model="form.credentials.username" type="text" size="sm" />
            </div>
            <div>
              <label class="mb-1 block text-xs font-medium text-(--text-muted)">{{
                t('erpSync.form.passwordPlaceholder')
              }}</label>
              <AppInput v-model="form.credentials.password" type="password" size="sm" />
            </div>
          </div>
          <div v-if="form.authType === 'oauth2'" class="space-y-3">
            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="mb-1 block text-xs font-medium text-(--text-muted)">Client ID</label>
                <AppInput
                  v-model="form.credentials.clientId"
                  type="text"
                  :placeholder="t('erpSync.form.clientIdPlaceholder')"
                  size="sm"
                />
              </div>
              <div>
                <label class="mb-1 block text-xs font-medium text-(--text-muted)">Client Secret</label>
                <AppInput
                  v-model="form.credentials.clientSecret"
                  type="password"
                  :placeholder="t('erpSync.form.clientSecretPlaceholder')"
                  size="sm"
                />
              </div>
            </div>
            <div>
              <label class="mb-1 block text-xs font-medium text-(--text-muted)">Token URL</label>
              <AppInput
                v-model="form.credentials.tokenUrl"
                type="url"
                :placeholder="t('erpSync.form.tokenUrlPlaceholder')"
                size="sm"
              />
            </div>
          </div>
          <p v-if="editingConnection" class="text-xs text-(--text-muted)">
            {{ t('erpSync.form.keepCredentialsHint') }}
          </p>
          <div>
            <label class="mb-1 block text-xs font-medium text-(--text-muted)">{{
              t('erpSync.syncDirection')
            }}</label>
            <Select
              v-model="form.syncDirection"
              data-testid="erp-sync-direction-select"
              :options="syncDirectionOptions"
              size="sm"
            />
          </div>
          <p
            v-if="hasUnsupportedCapability"
            data-testid="erp-sync-unsupported-capability-hint"
            class="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-(--text-main)"
          >
            {{ t('erpSync.form.unsupportedCapabilityHint') }}
          </p>
          <label
            v-if="editingConnection"
            class="flex cursor-pointer items-center gap-2.5 pt-1"
            data-testid="erp-sync-enabled-toggle"
          >
            <AppCheckbox v-model="form.enabled" />
            <span class="text-sm text-(--text-main)">{{
              form.enabled ? t('erpSync.enabled') : t('erpSync.disabled')
            }}</span>
          </label>
        </div>
        <template #footer>
          <AppButton variant="outline" size="sm" :disabled="saving" @click="showFormModal = false">
            {{ t('erpSync.form.cancel') }}
          </AppButton>
          <AppButton variant="primary" size="sm" :disabled="saving" @click="saveConnection">
            <template #icon-left>
              <AppIcon v-if="saving" name="spinner" class="size-4 animate-spin" />
            </template>
            {{ t('erpSync.form.save') }}
          </AppButton>
        </template>
      </Modal>

      <!-- 删除确认弹窗 -->
      <ConfirmDialog
        v-model="showDeleteConfirm"
        type="danger"
        :title="t('erpSync.deleteConnection')"
        :message="t('erpSync.deleteConfirm')"
        :confirm-text="t('common.confirm')"
        :loading="deleting"
        @confirm="confirmDelete"
      />
    </template>
  </ManagementListShell>
</template>

<script setup>
import { ref, computed, onMounted, onActivated, onDeactivated, onUnmounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useAuth } from '@/composables/useAuth';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { ErrorCode } from '@/utils/error-codes';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { isAbortError } from '@/utils/app-error';
import { HTTP_TIMEOUT } from '@/utils/http-core';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import SyncRingButton from '@/components/ui/SyncRingButton.vue';
import Select from '@/components/ui/Select.vue';
import Modal from '@/components/ui/Modal.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import { formatDate } from '@/utils/formatters';
import { formatReadableLabel } from '@/utils/event-display';

const { t } = useI18n();
const { addToast } = useToast();
const { authFetchJson } = useAuth();
const { publishDomainRefresh, subscribeModule, getTopicVersion } = useAppRefreshBus();

const connections = ref([]);
const loading = ref(true);
// 加载失败信息：区分 403 权限不足与网络错误，而非误显示为空状态
const loadError = ref('');
const loadErrorCode = ref(null);
const syncingId = ref(null);
const stats = ref({});
const logs = ref([]);
const logsLoading = ref(false);
const showLogsModal = ref(false);
const showFormModal = ref(false);
const editingConnection = ref(null);
const saving = ref(false);
const showDeleteConfirm = ref(false);
const deleting = ref(false);
const deleteTargetId = ref(null);
let loadReqId = 0;
let logsReqId = 0;

function createEmptyCredentials() {
  return {
    apiKey: '',
    username: '',
    password: '',
    clientId: '',
    clientSecret: '',
    tokenUrl: '',
  };
}

function cloneConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return {};
  }
  return JSON.parse(JSON.stringify(config));
}

// 与后端 functions/lib/hono/routes/manage/erp-sync.js 真实已实现能力集严格对齐
const IMPLEMENTED_ADAPTER_TYPES = new Set(['generic']);
const IMPLEMENTED_AUTH_TYPES = new Set(['api_key', 'basic']);
const IMPLEMENTED_SYNC_DIRECTIONS = new Set(['push']);

const form = ref({
  name: '',
  adapterType: 'generic',
  baseUrl: '',
  authType: 'api_key',
  credentials: createEmptyCredentials(),
  config: {},
  syncDirection: 'push',
  enabled: true,
});

function formatComingSoonOptionLabel(label) {
  return t('erpSync.optionComingSoon', '{label}（即将支持）', { label });
}

function appendLegacyOptionIfMissing(options, currentValue, labelNamespace) {
  if (!currentValue || options.some((option) => option.value === currentValue)) {
    return options;
  }
  return [
    ...options,
    {
      value: currentValue,
      label: formatComingSoonOptionLabel(translatedLabel(labelNamespace, currentValue)),
      disabled: true,
    },
  ];
}

const adapterTypeOptions = computed(() =>
  appendLegacyOptionIfMissing(
    [
      { value: 'generic', label: t('erpSync.adapter.generic') },
      {
        value: 'kingdee',
        label: formatComingSoonOptionLabel(t('erpSync.adapter.kingdee')),
        disabled: true,
      },
      {
        value: 'yonyou',
        label: formatComingSoonOptionLabel(t('erpSync.adapter.yonyou')),
        disabled: true,
      },
      {
        value: 'sap',
        label: formatComingSoonOptionLabel(t('erpSync.adapter.sap')),
        disabled: true,
      },
    ],
    form.value.adapterType,
    'erpSync.adapter'
  )
);

const authTypeOptions = computed(() =>
  appendLegacyOptionIfMissing(
    [
      { value: 'api_key', label: t('erpSync.auth.api_key') },
      { value: 'basic', label: t('erpSync.auth.basic') },
      {
        value: 'oauth2',
        label: formatComingSoonOptionLabel(t('erpSync.auth.oauth2')),
        disabled: true,
      },
    ],
    form.value.authType,
    'erpSync.auth'
  )
);

const syncDirectionOptions = computed(() =>
  appendLegacyOptionIfMissing(
    [
      { value: 'push', label: t('erpSync.direction.push') },
      {
        value: 'pull',
        label: formatComingSoonOptionLabel(t('erpSync.direction.pull')),
        disabled: true,
      },
      {
        value: 'bidirectional',
        label: formatComingSoonOptionLabel(t('erpSync.direction.bidirectional')),
        disabled: true,
      },
    ],
    form.value.syncDirection,
    'erpSync.direction'
  )
);

const hasUnsupportedCapability = computed(
  () =>
    !IMPLEMENTED_ADAPTER_TYPES.has(form.value.adapterType) ||
    !IMPLEMENTED_AUTH_TYPES.has(form.value.authType) ||
    !IMPLEMENTED_SYNC_DIRECTIONS.has(form.value.syncDirection)
);

function resetForm() {
  form.value = {
    name: '',
    adapterType: 'generic',
    baseUrl: '',
    authType: 'api_key',
    credentials: createEmptyCredentials(),
    config: {},
    syncDirection: 'push',
    enabled: true,
  };
  editingConnection.value = null;
}

function openCreateModal() {
  resetForm();
  showFormModal.value = true;
}

function openEditModal(conn) {
  editingConnection.value = conn;
  form.value = {
    name: conn.name || '',
    adapterType: conn.adapterType || 'generic',
    baseUrl: conn.baseUrl || '',
    authType: conn.authType || 'api_key',
    // 不回填 credentials：列表接口仅返回脱敏标记，保持空串输入，未改动时提交省略 credentials
    credentials: createEmptyCredentials(),
    config: cloneConfig(conn.config),
    syncDirection: conn.syncDirection || 'push',
    enabled: conn.enabled !== false,
  };
  showFormModal.value = true;
}

let lastSettingsVersion = getTopicVersion('settings');
let connectionsAbortController = null;
let logsAbortController = null;
const statsAbortControllers = new Map();
const statsRequestSeqs = new Map();
const unmountAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;

function abortAllStatsRequests() {
  for (const controller of statsAbortControllers.values()) {
    controller.abort();
  }
  statsAbortControllers.clear();
}

function abortBackgroundLoads() {
  loadReqId += 1;
  if (connectionsAbortController) {
    connectionsAbortController.abort();
    connectionsAbortController = null;
  }
  abortAllStatsRequests();
  logsReqId += 1;
  if (logsAbortController) {
    logsAbortController.abort();
    logsAbortController = null;
  }
}

async function loadConnections() {
  const reqId = ++loadReqId;
  if (connectionsAbortController) {
    connectionsAbortController.abort();
  }
  abortAllStatsRequests();
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  connectionsAbortController = controller;

  loading.value = true;
  loadError.value = '';
  loadErrorCode.value = null;
  try {
    const data = await authFetchJson(
      '/api/manage/erp-sync/connections',
      controller ? { signal: controller.signal } : undefined
    );
    if (reqId !== loadReqId || controller?.signal.aborted) return;
    connections.value = data.data || [];
    lastSettingsVersion = getTopicVersion('settings');
    // 清理已移除连接的旧统计缓存，再为活跃连接拉取带序号/中止守卫的统计
    const activeIds = new Set(connections.value.map((conn) => conn.id));
    for (const existingId of Object.keys(stats.value)) {
      if (!activeIds.has(existingId)) {
        delete stats.value[existingId];
      }
    }
    for (const conn of connections.value) {
      void loadStats(conn.id);
    }
  } catch (err) {
    if (reqId !== loadReqId || isAbortError(err)) return;
    loadErrorCode.value = classifyError(err);
    loadError.value = extractErrorMessage(err, t('common.text.load_failed'));
  } finally {
    if (connectionsAbortController === controller) {
      connectionsAbortController = null;
    }
    if (reqId === loadReqId) {
      loading.value = false;
    }
  }
}

async function loadStats(connId) {
  if (!connId) return;
  const seq = (statsRequestSeqs.get(connId) || 0) + 1;
  statsRequestSeqs.set(connId, seq);

  const prevController = statsAbortControllers.get(connId);
  if (prevController) {
    prevController.abort();
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  if (controller) {
    statsAbortControllers.set(connId, controller);
  }

  try {
    const data = await authFetchJson(
      `/api/manage/erp-sync/connections/${connId}/stats`,
      controller ? { signal: controller.signal } : undefined
    );
    if (seq !== statsRequestSeqs.get(connId) || controller?.signal.aborted) return;
    stats.value[connId] = data.data;
  } catch (err) {
    if (isAbortError(err)) return;
    /* 忽略统计加载失败 */
  } finally {
    if (controller && statsAbortControllers.get(connId) === controller) {
      statsAbortControllers.delete(connId);
    }
  }
}

function buildCleanCredentials(authType, rawCredentials = {}) {
  const allowedKeysByAuthType = {
    api_key: ['apiKey'],
    basic: ['username', 'password'],
    oauth2: ['clientId', 'clientSecret', 'tokenUrl'],
  };
  const allowedKeys = allowedKeysByAuthType[authType] || [];
  const clean = {};
  for (const key of allowedKeys) {
    const val = typeof rawCredentials[key] === 'string' ? rawCredentials[key].trim() : '';
    if (val && val !== '***') {
      clean[key] = val;
    }
  }
  return clean;
}

async function saveConnection() {
  if (saving.value) return;
  // 必填校验：空名称/空地址直接拦截，避免保存出无法使用的连接
  if (!form.value.name.trim()) {
    addToast({ type: 'warning', message: t('erpSync.form.nameRequired') });
    return;
  }
  if (!form.value.baseUrl.trim()) {
    addToast({ type: 'warning', message: t('erpSync.form.baseUrlRequired') });
    return;
  }
  saving.value = true;
  try {
    const cleanCredentials = buildCleanCredentials(form.value.authType, form.value.credentials);
    const body = {
      name: form.value.name.trim(),
      adapterType: form.value.adapterType,
      baseUrl: form.value.baseUrl.trim(),
      authType: form.value.authType,
      config: cloneConfig(form.value.config),
      syncDirection: form.value.syncDirection,
    };

    if (editingConnection.value) {
      body.enabled = Boolean(form.value.enabled);
      if (Object.keys(cleanCredentials).length > 0) {
        body.credentials = cleanCredentials;
      }
      await authFetchJson(`/api/manage/erp-sync/connections/${editingConnection.value.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } else {
      body.credentials = cleanCredentials;
      await authFetchJson('/api/manage/erp-sync/connections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }
    showFormModal.value = false;
    addToast({ type: 'success', message: t('common.action.save_success', '保存成功') });
    await loadConnections();
  } catch (err) {
    addToast({ type: 'error', message: extractErrorMessage(err, t('common.operationFailed')) });
  } finally {
    saving.value = false;
  }
}

function deleteConnection(id) {
  deleteTargetId.value = id;
  showDeleteConfirm.value = true;
}

async function confirmDelete() {
  if (!deleteTargetId.value || deleting.value) return;
  deleting.value = true;
  try {
    await authFetchJson(`/api/manage/erp-sync/connections/${deleteTargetId.value}`, { method: 'DELETE' });
    addToast({ type: 'success', message: t('common.action.delete_success', '删除成功') });
    showDeleteConfirm.value = false;
    deleteTargetId.value = null;
    await loadConnections();
  } catch (err) {
    addToast({ type: 'error', message: extractErrorMessage(err, t('common.operationFailed')) });
  } finally {
    deleting.value = false;
  }
}

async function testConnection(id) {
  if (syncingId.value !== null) return;
  syncingId.value = id;
  try {
    const data = await authFetchJson(`/api/manage/erp-sync/connections/${id}/test`, {
      method: 'POST',
      timeout: HTTP_TIMEOUT.LONG_OPERATION,
      ...(unmountAbortController ? { signal: unmountAbortController.signal } : {}),
    });
    if (unmountAbortController?.signal.aborted) return;
    if (data.data?.success) {
      addToast({ type: 'success', message: t('erpSync.actions.testSuccess') });
    } else {
      addToast({ type: 'error', message: data.data?.message || t('erpSync.actions.testFailed') });
    }
  } catch (err) {
    if (isAbortError(err) || unmountAbortController?.signal.aborted) return;
    addToast({
      type: 'error',
      message: extractErrorMessage(err, t('erpSync.actions.testFailed')),
    });
  } finally {
    syncingId.value = null;
  }
}

async function triggerSync(id) {
  if (syncingId.value !== null) return;
  syncingId.value = id;
  try {
    const data = await authFetchJson(`/api/manage/erp-sync/connections/${id}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
      timeout: HTTP_TIMEOUT.LONG_OPERATION,
      ...(unmountAbortController ? { signal: unmountAbortController.signal } : {}),
    });
    if (unmountAbortController?.signal.aborted) return;
    if (data.data?.status === 'success') {
      addToast({ type: 'success', message: t('erpSync.actions.syncSuccess') });
      publishDomainRefresh('all');
    } else {
      // 部分成功/失败必须给出与结果一致的反馈，不能复用"同步成功"文案
      addToast({
        type: 'warning',
        message: data.data?.message || t('erpSync.actions.syncFailed'),
      });
      if (data.data?.status === 'partial') {
        publishDomainRefresh('all');
      }
    }
    await loadConnections();
  } catch (err) {
    if (isAbortError(err) || unmountAbortController?.signal.aborted) return;
    addToast({
      type: 'error',
      message: extractErrorMessage(err, t('erpSync.actions.syncFailed')),
    });
  } finally {
    syncingId.value = null;
  }
}

async function viewLogs(connId) {
  const reqId = ++logsReqId;
  if (logsAbortController) {
    logsAbortController.abort();
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  logsAbortController = controller;
  logs.value = [];
  logsLoading.value = true;
  showLogsModal.value = true;
  try {
    const data = await authFetchJson(
      `/api/manage/erp-sync/logs?connectionId=${connId}&limit=50`,
      controller ? { signal: controller.signal } : undefined
    );
    if (reqId !== logsReqId || controller?.signal.aborted) return;
    logs.value = data.data || [];
  } catch (err) {
    if (reqId !== logsReqId || isAbortError(err)) return;
    showLogsModal.value = false;
    addToast({ type: 'error', message: extractErrorMessage(err, t('common.loadFailed')) });
  } finally {
    if (logsAbortController === controller) {
      logsAbortController = null;
    }
    if (reqId === logsReqId) {
      logsLoading.value = false;
    }
  }
}

function syncStatusClass(status) {
  if (status === 'success') return 'text-success';
  if (status === 'failed') return 'text-danger';
  if (status === 'partial') return 'text-warning';
  return 'text-(--text-muted)';
}

function logStatusClass(status) {
  if (status === 'success') return 'text-success';
  if (status === 'failed') return 'text-danger';
  if (status === 'pending') return 'text-warning';
  if (status === 'conflict') return 'text-warning';
  return 'text-(--text-muted)';
}

const ERP_SYNC_LABEL_KEYS = {
  'erpSync.adapter': {
    generic: 'erpSync.adapter.generic',
    rest: 'erpSync.adapter.rest',
    kingdee: 'erpSync.adapter.kingdee',
    yonyou: 'erpSync.adapter.yonyou',
    sap: 'erpSync.adapter.sap',
  },
  'erpSync.auth': {
    api_key: 'erpSync.auth.api_key',
    basic: 'erpSync.auth.basic',
    oauth2: 'erpSync.auth.oauth2',
  },
  'erpSync.direction': {
    push: 'erpSync.direction.push',
    pull: 'erpSync.direction.pull',
    bidirectional: 'erpSync.direction.bidirectional',
  },
  'erpSync.syncStatus': {
    success: 'erpSync.syncStatus.success',
    partial: 'erpSync.syncStatus.partial',
    failed: 'erpSync.syncStatus.failed',
    never: 'erpSync.syncStatus.never',
  },
  'erpSync.entity': {
    product: 'erpSync.entity.product',
    customer: 'erpSync.entity.customer',
    order: 'erpSync.entity.order',
  },
  'erpSync.action': {
    create: 'erpSync.action.create',
    update: 'erpSync.action.update',
    delete: 'erpSync.action.delete',
  },
  'erpSync.logStatus': {
    pending: 'erpSync.logStatus.pending',
    success: 'erpSync.logStatus.success',
    failed: 'erpSync.logStatus.failed',
    conflict: 'erpSync.logStatus.conflict',
  },
};

function translatedLabel(path, value) {
  const key = ERP_SYNC_LABEL_KEYS[path]?.[value];
  if (key) return t(key, formatReadableLabel(value));
  return formatReadableLabel(value);
}

let hasMountedOnce = false;
let stopSettingsSubscription = null;

const startRefreshSubscription = () => {
  if (stopSettingsSubscription) return;
  stopSettingsSubscription = subscribeModule('settings', () => {
    if (!showFormModal.value && syncingId.value === null) {
      void loadConnections();
    }
  });
};

const stopRefreshSubscription = () => {
  stopSettingsSubscription?.();
  stopSettingsSubscription = null;
};

onMounted(() => {
  hasMountedOnce = true;
  startRefreshSubscription();
  void loadConnections();
});

onActivated(() => {
  startRefreshSubscription();
  if (!hasMountedOnce) return;
  if (getTopicVersion('settings') !== lastSettingsVersion && !showFormModal.value) {
    void loadConnections();
  }
});

onDeactivated(() => {
  stopRefreshSubscription();
  abortBackgroundLoads();
});

onUnmounted(() => {
  stopRefreshSubscription();
  abortBackgroundLoads();
  unmountAbortController?.abort();
});
</script>
