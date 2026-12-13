<template>
  <ManagementListShell :title="t('erpSync.title')" :description="t('erpSync.connections')">
    <template #actions>
      <AppButton variant="primary" @click="openCreateModal">
        <template #icon-left>
          <AppIcon name="plus" class="size-4" />
        </template>
        {{ t('erpSync.addConnection') }}
      </AppButton>
    </template>

    <template #content>
      <!-- 加载状态 -->
      <div v-if="loading" class="space-y-4">
        <Skeleton v-for="i in 3" :key="i" class="h-28 rounded-2xl" />
      </div>

      <!-- 加载失败：错误态 + 重试，不与空状态混淆 -->
      <div
        v-else-if="loadError"
        class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-8"
      >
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
      <div
        v-else-if="connections.length === 0"
        class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-8"
      >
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
          <div class="flex items-start justify-between">
            <div class="flex-1">
              <div class="flex items-center gap-2">
                <h3 class="text-sm font-medium text-(--text-main)">{{ conn.name }}</h3>
                <StatusBadge :variant="conn.enabled ? 'success' : 'neutral'" :outline="!conn.enabled">
                  {{ conn.enabled ? t('erpSync.enabled') : t('erpSync.disabled') }}
                </StatusBadge>
                <span class="rounded bg-(--bg-hover) px-1.5 py-0.5 text-xs text-(--text-muted)">
                  {{ translatedLabel('erpSync.adapter', conn.adapterType) }}
                </span>
                <span class="rounded bg-(--bg-hover) px-1.5 py-0.5 text-xs text-(--text-muted)">
                  {{ translatedLabel('erpSync.direction', conn.syncDirection) }}
                </span>
              </div>
              <p class="mt-1 text-xs text-(--text-muted)">{{ conn.baseUrl }}</p>
              <div class="mt-2 flex items-center gap-4 text-xs text-(--text-muted)">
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
            <div class="flex items-center gap-2">
              <AppButton
                variant="outline"
                size="sm"
                :disabled="syncingId === conn.id"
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
        <table v-if="logs.length > 0" class="w-full text-sm">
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
              <td class="py-2 pr-3">{{ translatedLabel('erpSync.entity', log.entityType) }}</td>
              <td class="py-2 pr-3">
                {{ translatedLabel('erpSync.direction', log.direction) }}
              </td>
              <td class="py-2 pr-3">{{ translatedLabel('erpSync.action', log.action) }}</td>
              <td class="py-2 pr-3">
                <span :class="logStatusClass(log.status)">
                  {{ translatedLabel('erpSync.logStatus', log.status) }}
                </span>
              </td>
              <td class="py-2 pr-3 font-mono text-xs">{{ log.entityId || '-' }}</td>
              <td class="py-2 pr-3 text-xs text-danger">{{ log.errorMessage || '-' }}</td>
              <td class="py-2 text-xs text-(--text-muted)">{{ formatDate(log.createdAt) }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="py-8 text-center text-(--text-muted)">
          {{ t('erpSync.logs.noData') }}
        </div>
      </Modal>

      <!-- 创建/编辑连接弹窗 -->
      <Modal
        v-model="showFormModal"
        :title="editingConnection ? t('erpSync.editConnection') : t('erpSync.addConnection')"
        size="lg"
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
              :options="syncDirectionOptions"
              size="sm"
            />
          </div>
        </div>
        <template #footer>
          <AppButton variant="outline" size="sm" @click="showFormModal = false">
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
import { ref, computed, onMounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useAuth } from '@/composables/useAuth';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import SyncRingButton from '@/components/ui/SyncRingButton.vue';
import Select from '@/components/ui/Select.vue';
import Modal from '@/components/ui/Modal.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import { formatDate } from '@/utils/formatters';
import { formatReadableLabel } from '@/utils/event-display';

const { t } = useI18n();
const { addToast } = useToast();
const { authFetchJson } = useAuth();

const connections = ref([]);
const loading = ref(true);
// 加载失败信息：非空时渲染错误态 + 重试，而非误显示为"还没有连接"的空状态
const loadError = ref('');
const syncingId = ref(null);
const stats = ref({});
const logs = ref([]);
const showLogsModal = ref(false);
const showFormModal = ref(false);
const editingConnection = ref(null);
const saving = ref(false);
const showDeleteConfirm = ref(false);
const deleting = ref(false);
const deleteTargetId = ref(null);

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

const form = ref({
  name: '',
  adapterType: 'generic',
  baseUrl: '',
  authType: 'api_key',
  credentials: createEmptyCredentials(),
  config: {},
  syncDirection: 'bidirectional',
});

const adapterTypeOptions = computed(() => [
  { value: 'generic', label: t('erpSync.adapter.generic') },
  { value: 'rest', label: t('erpSync.adapter.rest') },
  { value: 'kingdee', label: t('erpSync.adapter.kingdee') },
  { value: 'yonyou', label: t('erpSync.adapter.yonyou') },
  { value: 'sap', label: t('erpSync.adapter.sap') },
]);

const authTypeOptions = computed(() => [
  { value: 'api_key', label: t('erpSync.auth.api_key') },
  { value: 'basic', label: t('erpSync.auth.basic') },
  { value: 'oauth2', label: t('erpSync.auth.oauth2') },
]);

const syncDirectionOptions = computed(() => [
  { value: 'bidirectional', label: t('erpSync.direction.bidirectional') },
  { value: 'push', label: t('erpSync.direction.push') },
  { value: 'pull', label: t('erpSync.direction.pull') },
]);

function resetForm() {
  form.value = {
    name: '',
    adapterType: 'generic',
    baseUrl: '',
    authType: 'api_key',
    credentials: createEmptyCredentials(),
    config: {},
    syncDirection: 'bidirectional',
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
    syncDirection: conn.syncDirection || 'bidirectional',
  };
  showFormModal.value = true;
}

async function loadConnections() {
  loading.value = true;
  loadError.value = '';
  try {
    const data = await authFetchJson('/api/manage/erp-sync/connections');
    connections.value = data.data || [];
    // 加载每个连接的统计
    for (const conn of connections.value) {
      loadStats(conn.id);
    }
  } catch (err) {
    loadError.value = err?.message || t('common.text.load_failed');
  } finally {
    loading.value = false;
  }
}

async function loadStats(connId) {
  try {
    const data = await authFetchJson(`/api/manage/erp-sync/connections/${connId}/stats`);
    stats.value[connId] = data.data;
  } catch {
    /* 忽略统计加载失败 */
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
    addToast({ type: 'success', message: t('erpSync.form.save') });
    await loadConnections();
  } catch (err) {
    addToast({ type: 'error', message: err.message });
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
    addToast({ type: 'success', message: t('erpSync.deleteConnection') });
    showDeleteConfirm.value = false;
    deleteTargetId.value = null;
    await loadConnections();
  } catch (err) {
    addToast({ type: 'error', message: err.message });
  } finally {
    deleting.value = false;
  }
}

async function testConnection(id) {
  syncingId.value = id;
  try {
    const data = await authFetchJson(`/api/manage/erp-sync/connections/${id}/test`, { method: 'POST' });
    if (data.data?.success) {
      addToast({ type: 'success', message: t('erpSync.actions.testSuccess') });
    } else {
      addToast({ type: 'error', message: data.data?.message || t('erpSync.actions.testFailed') });
    }
  } catch {
    addToast({ type: 'error', message: t('erpSync.actions.testFailed') });
  } finally {
    syncingId.value = null;
  }
}

async function triggerSync(id) {
  syncingId.value = id;
  try {
    const data = await authFetchJson(`/api/manage/erp-sync/connections/${id}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (data.data?.status === 'success') {
      addToast({ type: 'success', message: t('erpSync.actions.syncSuccess') });
    } else {
      // 部分成功/失败必须给出与结果一致的反馈，不能复用"同步成功"文案
      addToast({
        type: 'warning',
        message: data.data?.message || t('erpSync.actions.syncFailed'),
      });
    }
    await loadConnections();
  } catch {
    addToast({ type: 'error', message: t('erpSync.actions.syncFailed') });
  } finally {
    syncingId.value = null;
  }
}

async function viewLogs(connId) {
  try {
    const data = await authFetchJson(`/api/manage/erp-sync/logs?connectionId=${connId}&limit=50`);
    logs.value = data.data || [];
    showLogsModal.value = true;
  } catch (err) {
    addToast({ type: 'error', message: err.message });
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

onMounted(loadConnections);
</script>
