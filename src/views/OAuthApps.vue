<template>
  <ManagementListShell :title="t('oauth.title')" :description="t('oauth.apps')">
    <template #actions>
      <AppButton v-if="errorCode !== ErrorCode.FORBIDDEN" variant="primary" @click="openCreateModal">
        <template #icon-left>
          <AppIcon name="plus" class="size-4" />
        </template>
        {{ t('oauth.addApp') }}
      </AppButton>
    </template>

    <template #content>
      <!-- 加载状态 -->
      <div v-if="loading" class="space-y-4">
        <Skeleton v-for="i in 3" :key="i" class="h-24 rounded-2xl" />
      </div>

      <!-- 权限不足态 -->
      <div v-else-if="errorCode === ErrorCode.FORBIDDEN" class="py-8">
        <PermissionDeniedState
          :title="t('oauth.permissionDenied', 'OAuth 应用管理权限不足')"
          :description="loadError || t('oauth.permissionDeniedDesc')"
          required-permission="admin:full"
          @retry="loadClients"
        />
      </div>

      <!-- 加载失败：错误态 + 重试 -->
      <div v-else-if="loadError" class="py-8">
        <EmptyState
          tone="danger"
          :title="t('common.error.network_error')"
          :description="loadError"
        >
          <template #action>
            <AppButton variant="secondary" :text="t('common.action.retry')" @click="loadClients" />
          </template>
        </EmptyState>
      </div>

      <!-- 空状态 -->
      <div v-else-if="clients.length === 0" class="py-8">
        <EmptyState icon="key" :title="t('oauth.empty')" />
      </div>

      <!-- 应用列表 -->
      <div v-else class="space-y-4">
        <div
          v-for="client in clients"
          :key="client.id"
          class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4"
        >
          <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <h3 class="text-sm font-medium text-(--text-main)">{{ client.name }}</h3>
                <StatusBadge
                  :variant="client.enabled ? 'success' : 'neutral'"
                  :outline="!client.enabled"
                >
                  {{ client.enabled ? t('oauth.enabled') : t('oauth.disabled') }}
                </StatusBadge>
              </div>
              <p v-if="client.description" class="mt-1 text-xs text-(--text-muted)">
                {{ client.description }}
              </p>
              <div class="mt-2 space-y-1">
                <div class="flex flex-wrap items-center gap-2 text-xs">
                  <span class="text-(--text-muted)">{{ t('oauth.clientId') }}:</span>
                  <code
                    class="max-w-full truncate rounded bg-(--bg-hover) px-1.5 py-0.5 font-mono text-(--text-main)"
                    >{{ client.clientId }}</code
                  >
                  <AppButton
                    variant="ghost"
                    size="sm"
                    class="!size-6 !p-0"
                    :title="t('common.copy', '复制')"
                    :aria-label="t('common.copy', '复制')"
                    @click="copyToClipboard(client.clientId)"
                  >
                    <template #icon-left>
                      <AppIcon name="clipboard" class="size-3" />
                    </template>
                  </AppButton>
                </div>
                <div class="flex flex-wrap gap-1">
                  <span
                    v-for="uri in client.redirectUris"
                    :key="uri"
                    class="rounded bg-(--bg-hover) px-1.5 py-0.5 text-xs break-all text-(--text-muted)"
                  >
                    {{ uri }}
                  </span>
                </div>
                <div class="flex flex-wrap gap-1">
                  <span
                    v-for="scope in client.scopes"
                    :key="scope"
                    class="rounded bg-info/10 px-1.5 py-0.5 text-xs whitespace-nowrap text-info"
                  >
                    {{ scope }}
                  </span>
                </div>
              </div>
            </div>
            <div class="flex shrink-0 flex-wrap items-center gap-2">
              <AppButton
                variant="outline"
                size="sm"
                :title="t('oauth.editApp')"
                :aria-label="t('oauth.editApp')"
                @click="openEditModal(client)"
              >
                <template #icon-left>
                  <AppIcon name="pencil" class="size-4" />
                </template>
              </AppButton>
              <AppButton
                variant="outline"
                size="sm"
                :title="t('oauth.actions.regenerateSecret')"
                :aria-label="t('oauth.actions.regenerateSecret')"
                @click="requestRegenerateSecret(client)"
              >
                <template #icon-left>
                  <AppIcon name="arrow-path" class="size-4" />
                </template>
              </AppButton>
              <AppButton variant="outline" size="sm" @click="viewTokens(client)">
                <template #icon-left>
                  <AppIcon name="key" class="size-4" />
                </template>
                {{ t('oauth.actions.viewTokens') }}
              </AppButton>
              <AppButton
                variant="outline"
                size="sm"
                class="text-danger"
                :title="t('oauth.deleteApp')"
                :aria-label="t('oauth.deleteApp')"
                @click="deleteClient(client.id)"
              >
                <template #icon-left>
                  <AppIcon name="trash" class="size-4" />
                </template>
              </AppButton>
            </div>
          </div>
        </div>
      </div>

      <!-- 令牌弹窗 -->
      <Modal v-model="showTokensModal" :labelled-by="tokensModalTitleId" size="2xl">
        <template #header>
          <div class="flex items-center justify-between gap-3">
            <h3 :id="tokensModalTitleId" class="text-lg font-semibold text-(--text-main)">
              {{ t('oauth.tokens.title') }}
            </h3>
            <AppButton
              variant="outline"
              size="sm"
              class="text-danger"
              :disabled="tokensLoading || tokens.length === 0 || revoking"
              @click="revokeAllTokens"
            >
              {{ t('oauth.actions.revokeTokens') }}
            </AppButton>
          </div>
        </template>

        <div v-if="tokensLoading" class="flex items-center justify-center py-8">
          <AppIcon name="spinner" class="text-primary size-6 animate-spin" />
        </div>
        <div v-else-if="tokens.length > 0" class="-mx-2 overflow-x-auto px-2">
          <table class="w-full text-sm">
            <thead>
              <tr class="border-b border-(--border-color) text-left text-xs text-(--text-muted)">
                <th class="pr-3 pb-2">{{ t('oauth.tokens.tokenId', '令牌标识') }}</th>
                <th class="pr-3 pb-2">{{ t('oauth.tokens.status', '状态') }}</th>
                <th class="pr-3 pb-2">{{ t('oauth.tokens.scopes') }}</th>
                <th class="pr-3 pb-2">{{ t('oauth.tokens.expiresAt') }}</th>
                <th class="pb-2">{{ t('oauth.tokens.createdAt') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="token in tokens"
                :key="token.id"
                class="border-b border-(--border-color) last:border-0"
              >
                <td class="py-2 pr-3 font-mono text-xs">{{ token.tokenHint }}</td>
                <td class="py-2 pr-3">
                  <StatusBadge
                    :variant="
                      token.revoked ? 'danger' : token.isExpired ? 'warning' : 'success'
                    "
                  >
                    {{
                      token.revoked
                        ? t('oauth.tokens.statusRevoked', '已撤销')
                        : token.isExpired
                          ? t('oauth.tokens.statusExpired', '已过期')
                          : t('oauth.tokens.statusActive', '有效')
                    }}
                  </StatusBadge>
                </td>
                <td class="py-2 pr-3">
                  <span
                    v-for="s in token.scopes"
                    :key="s"
                    class="mr-1 rounded bg-info/10 px-1 text-xs text-info"
                  >
                    {{ s }}
                  </span>
                </td>
                <td class="py-2 pr-3 text-xs">{{ formatDate(token.expiresAt) }}</td>
                <td class="py-2 text-xs text-(--text-muted)">{{ formatDate(token.createdAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="py-8 text-center text-(--text-muted)">
          {{ t('oauth.tokens.noData') }}
        </div>
      </Modal>

      <!-- 创建/编辑应用弹窗 -->
      <Modal
        v-model="showFormModal"
        :title="editingClient ? t('oauth.editApp') : t('oauth.addApp')"
        size="lg"
        :closable="!createdSecret"
        :close-on-backdrop="!createdSecret && !saving"
      >
        <div class="space-y-4">
          <AppInput
            v-model="form.name"
            type="text"
            :disabled="Boolean(createdSecret)"
            :label="t('oauth.name')"
            :placeholder="t('oauth.form.namePlaceholder')"
            :error="formErrors.name"
            size="sm"
          />
          <AppInput
            v-model="form.description"
            type="text"
            :disabled="Boolean(createdSecret)"
            :label="t('oauth.description')"
            :placeholder="t('oauth.form.descriptionPlaceholder')"
            size="sm"
          />
          <fieldset class="space-y-1">
            <legend class="mb-1 block text-xs font-medium text-(--text-secondary)">{{
              t('oauth.redirectUris')
            }}</legend>
            <div class="space-y-1">
              <div
                v-for="(_uri, idx) in form.redirectUris"
                :key="idx"
                class="flex items-center gap-2"
              >
                <AppInput
                  v-model="form.redirectUris[idx]"
                  :aria-label="`${t('oauth.redirectUris')} ${idx + 1}`"
                  :disabled="Boolean(createdSecret)"
                  type="url"
                  class="flex-1"
                  size="sm"
                />
                <AppButton
                  variant="ghost"
                  size="sm"
                  :disabled="Boolean(createdSecret)"
                  :aria-label="t('oauth.form.removeUri', '移除回调地址')"
                  class="!size-6 !p-0 text-danger hover:text-danger"
                  @click="form.redirectUris.splice(idx, 1)"
                >
                  <template #icon-left>
                    <AppIcon name="x-mark" class="size-4" />
                  </template>
                </AppButton>
              </div>
              <AppButton
                v-if="!createdSecret"
                variant="ghost"
                size="sm"
                class="!h-auto !p-0 text-xs text-(--color-primary-text) hover:underline"
                @click="form.redirectUris.push('')"
              >
                + {{ t('oauth.redirectUris') }}
              </AppButton>
            </div>
          </fieldset>
          <fieldset>
            <legend class="mb-1 block text-xs font-medium text-(--text-secondary)">{{
              t('oauth.scopes')
            }}</legend>
            <div class="flex flex-wrap gap-2">
              <label
                v-for="scope in availableScopes"
                :key="scope"
                class="flex items-center gap-1 text-sm text-(--text-main)"
              >
                <AppCheckbox
                  v-model="form.scopes"
                  :value="scope"
                  :disabled="Boolean(createdSecret)"
                />
                {{ scope }}
              </label>
            </div>
          </fieldset>
          <label
            v-if="editingClient"
            class="inline-flex cursor-pointer items-center gap-2 text-sm text-(--text-main)"
          >
            <AppCheckbox v-model="form.enabled" :disabled="Boolean(createdSecret)" />
            <span>{{ t('oauth.enabled') }}</span>
          </label>
        </div>

        <!-- 创建成功后显示一次性密钥 -->
        <div
          v-if="createdSecret"
          data-testid="oauth-created-secret"
          class="mt-4 rounded-2xl border border-warning/30 bg-warning/5 p-3"
        >
          <p class="text-xs font-medium text-warning">{{ t('oauth.secretWarning') }}</p>
          <div class="mt-2 flex items-center gap-2">
            <code
              class="flex-1 rounded bg-(--bg-hover) px-2 py-1 font-mono text-xs break-all text-(--text-main)"
              >{{ createdSecret }}</code
            >
            <AppButton
              variant="ghost"
              size="sm"
              class="!size-8 !p-0"
              :title="t('common.copy', '复制')"
              :aria-label="t('common.copy', '复制')"
              @click="copyToClipboard(createdSecret)"
            >
              <template #icon-left>
                <AppIcon name="clipboard" class="size-4" />
              </template>
            </AppButton>
          </div>
        </div>

        <template #footer>
          <AppButton
            :variant="createdSecret ? 'primary' : 'outline'"
            size="sm"
            :disabled="saving"
            @click="showFormModal = false"
          >
            {{ createdSecret ? t('oauth.form.done', '完成') : t('oauth.form.cancel') }}
          </AppButton>
          <AppButton
            v-if="!createdSecret"
            variant="primary"
            size="sm"
            :loading="saving"
            :disabled="saving"
            @click="saveClient"
          >
            {{ t('oauth.form.save') }}
          </AppButton>
        </template>
      </Modal>

      <!-- 重新生成密钥展示弹窗 -->
      <Modal
        v-model="showRegeneratedSecretModal"
        :title="t('oauth.actions.regenerateSecret')"
        size="md"
        :closable="false"
        :close-on-backdrop="false"
      >
        <div class="space-y-3">
          <p class="text-sm font-medium text-warning">{{ t('oauth.secretWarning') }}</p>
          <div class="flex items-center gap-2">
            <code
              class="flex-1 rounded bg-(--bg-hover) px-2.5 py-2 font-mono text-xs break-all text-(--text-main)"
              >{{ regeneratedSecret }}</code
            >
            <AppButton
              variant="ghost"
              size="sm"
              class="!size-8 !p-0"
              :title="t('common.copy', '复制')"
              :aria-label="t('common.copy', '复制')"
              @click="copyToClipboard(regeneratedSecret)"
            >
              <template #icon-left>
                <AppIcon name="clipboard" class="size-4" />
              </template>
            </AppButton>
          </div>
        </div>
        <template #footer>
          <AppButton variant="primary" size="sm" @click="closeRegeneratedSecretModal">
            {{ t('oauth.form.done', '完成') }}
          </AppButton>
        </template>
      </Modal>

      <!-- 删除确认弹窗 -->
      <ConfirmDialog
        v-model="showDeleteConfirm"
        type="danger"
        :title="t('oauth.deleteApp')"
        :message="t('oauth.deleteConfirm')"
        :confirm-text="t('common.confirm')"
        :loading="deleting"
        @confirm="confirmDelete"
      />

      <!-- 撤销令牌确认弹窗 -->
      <ConfirmDialog
        v-model="showRevokeConfirm"
        type="warning"
        :title="t('oauth.actions.revokeTokens')"
        :message="t('oauth.actions.revokeTokensConfirm')"
        :confirm-text="t('common.confirm')"
        :loading="revoking"
        @confirm="confirmRevoke"
      />

      <!-- 重新生成密钥确认弹窗 -->
      <ConfirmDialog
        v-model="showRegenerateConfirm"
        type="warning"
        :title="t('oauth.actions.regenerateSecret')"
        :message="t('oauth.actions.regenerateSecretConfirm')"
        :confirm-text="t('common.confirm')"
        :loading="regenerating"
        @confirm="confirmRegenerateSecret"
      />
    </template>
  </ManagementListShell>
</template>

<script setup>
import { ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useClipboard } from '@/composables/useClipboard';
import { useAuth } from '@/composables/useAuth';
import { useKeepAliveRefresh } from '@/composables/useAsyncView';
import { normalizeOAuthToken } from '@/adapters/files-ops';
import { classifyError, extractErrorMessage } from '@/utils/api-helpers';
import { ErrorCode } from '@/utils/error-codes';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import Modal from '@/components/ui/Modal.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import { formatDate } from '@/utils/formatters';

const { t } = useI18n();
const { addToast } = useToast();
const { authFetchJson } = useAuth();
const { copy: copyToClipboard } = useClipboard();

const tokensModalTitleId = `oauth-tokens-title-${Math.random().toString(36).slice(2, 8)}`;

const clients = ref([]);
const loading = ref(true);
const loadError = ref('');
const errorCode = ref(null);
const formErrors = ref({ name: '' });
const tokens = ref([]);
const tokensLoading = ref(false);
const showTokensModal = ref(false);
const showFormModal = ref(false);
const editingClient = ref(null);
const selectedClientId = ref(null);
const saving = ref(false);
const createdSecret = ref(null);
const showDeleteConfirm = ref(false);
const deleting = ref(false);
const revoking = ref(false);
const deleteTargetId = ref(null);
const showRevokeConfirm = ref(false);
const showRegenerateConfirm = ref(false);
const regenerateTargetId = ref(null);
const regenerating = ref(false);
const showRegeneratedSecretModal = ref(false);
const regeneratedSecret = ref('');

let clientsRequestSeq = 0;
let tokensRequestSeq = 0;

const availableScopes = ['read', 'write', 'admin'];

const form = ref({
  name: '',
  description: '',
  redirectUris: [''],
  scopes: ['read'],
  enabled: true,
});

function resetForm() {
  form.value = {
    name: '',
    description: '',
    redirectUris: [''],
    scopes: ['read'],
    enabled: true,
  };
  formErrors.value = { name: '' };
  editingClient.value = null;
  createdSecret.value = null;
}

function openCreateModal() {
  resetForm();
  showFormModal.value = true;
}

function openEditModal(client) {
  editingClient.value = client;
  createdSecret.value = null;
  formErrors.value = { name: '' };
  form.value = {
    name: client.name,
    description: client.description || '',
    redirectUris: Array.isArray(client.redirectUris) ? [...client.redirectUris] : [''],
    scopes: Array.isArray(client.scopes) ? [...client.scopes] : ['read'],
    enabled: client.enabled !== false,
  };
  showFormModal.value = true;
}

async function loadClients() {
  const seq = ++clientsRequestSeq;
  loading.value = true;
  loadError.value = '';
  errorCode.value = null;
  try {
    const data = await authFetchJson('/api/manage/oauth/apps');
    if (seq !== clientsRequestSeq) return;
    clients.value = Array.isArray(data?.data) ? data.data : [];
  } catch (err) {
    if (seq !== clientsRequestSeq) return;
    errorCode.value = classifyError(err);
    loadError.value = extractErrorMessage(err, t('common.text.load_failed'));
  } finally {
    if (seq === clientsRequestSeq) {
      loading.value = false;
    }
  }
}

async function saveClient() {
  if (saving.value) return;
  formErrors.value.name = '';
  if (!form.value.name.trim()) {
    formErrors.value.name = t('oauth.form.nameRequired');
    return;
  }
  const validUris = form.value.redirectUris.map((u) => String(u || '').trim()).filter(Boolean);
  if (validUris.length === 0) {
    addToast({ type: 'error', message: t('oauth.form.redirectUrisRequired') });
    return;
  }

  saving.value = true;
  try {
    const body = {
      name: form.value.name.trim(),
      description: form.value.description || undefined,
      redirectUris: validUris,
      scopes: form.value.scopes,
    };

    if (editingClient.value) {
      body.enabled = Boolean(form.value.enabled);
      await authFetchJson(`/api/manage/oauth/apps/${editingClient.value.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      showFormModal.value = false;
      addToast({ type: 'success', message: t('oauth.form.save') });
    } else {
      const data = await authFetchJson('/api/manage/oauth/apps', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (data?.data?.clientSecret) {
        createdSecret.value = data.data.clientSecret;
      } else {
        showFormModal.value = false;
      }
      addToast({ type: 'success', message: t('oauth.addApp') });
    }
    await loadClients();
  } catch (err) {
    addToast({ type: 'error', message: extractErrorMessage(err, t('common.operationFailed')) });
  } finally {
    saving.value = false;
  }
}

function deleteClient(id) {
  deleteTargetId.value = id;
  showDeleteConfirm.value = true;
}

async function confirmDelete() {
  if (!deleteTargetId.value || deleting.value) return;
  deleting.value = true;
  try {
    await authFetchJson(`/api/manage/oauth/apps/${deleteTargetId.value}`, { method: 'DELETE' });
    addToast({ type: 'success', message: t('oauth.deleteApp') });
    showDeleteConfirm.value = false;
    deleteTargetId.value = null;
    await loadClients();
  } catch (err) {
    addToast({ type: 'error', message: extractErrorMessage(err, t('common.operationFailed')) });
  } finally {
    deleting.value = false;
  }
}

function requestRegenerateSecret(client) {
  regenerateTargetId.value = client.id;
  showRegenerateConfirm.value = true;
}

async function confirmRegenerateSecret() {
  if (!regenerateTargetId.value || regenerating.value) return;
  regenerating.value = true;
  try {
    const data = await authFetchJson(
      `/api/manage/oauth/apps/${regenerateTargetId.value}/regenerate-secret`,
      { method: 'POST' }
    );
    showRegenerateConfirm.value = false;
    regenerateTargetId.value = null;
    const secret = data?.data?.clientSecret || '';
    if (secret) {
      regeneratedSecret.value = secret;
      showRegeneratedSecretModal.value = true;
    }
    addToast({ type: 'success', message: t('oauth.actions.secretRegenerated') });
  } catch (err) {
    addToast({ type: 'error', message: extractErrorMessage(err, t('common.operationFailed')) });
  } finally {
    regenerating.value = false;
  }
}

function closeRegeneratedSecretModal() {
  showRegeneratedSecretModal.value = false;
  regeneratedSecret.value = '';
}

async function viewTokens(client) {
  const seq = ++tokensRequestSeq;
  selectedClientId.value = client.id;
  tokens.value = [];
  tokensLoading.value = true;
  showTokensModal.value = true;
  try {
    const data = await authFetchJson(`/api/manage/oauth/apps/${client.id}/tokens`);
    if (seq !== tokensRequestSeq) return;
    const rawList = Array.isArray(data?.data) ? data.data : [];
    // 后端出于安全不返回明文 accessToken（S-M1 哈希存储），统一经 adapter 渲染令牌元数据
    tokens.value = rawList.map((item) => normalizeOAuthToken(item));
  } catch (err) {
    if (seq !== tokensRequestSeq) return;
    addToast({ type: 'error', message: extractErrorMessage(err, t('common.loadFailed')) });
  } finally {
    if (seq === tokensRequestSeq) {
      tokensLoading.value = false;
    }
  }
}

function revokeAllTokens() {
  if (tokensLoading.value || tokens.value.length === 0) return;
  showRevokeConfirm.value = true;
}

async function confirmRevoke() {
  if (!selectedClientId.value || revoking.value) return;
  revoking.value = true;
  try {
    await authFetchJson(`/api/manage/oauth/apps/${selectedClientId.value}/revoke-tokens`, {
      method: 'POST',
    });
    addToast({ type: 'success', message: t('oauth.actions.tokensRevoked') });
    showRevokeConfirm.value = false;
    tokens.value = [];
  } catch (err) {
    addToast({ type: 'error', message: extractErrorMessage(err, t('common.operationFailed')) });
  } finally {
    revoking.value = false;
  }
}

useKeepAliveRefresh({
  topics: ['oauth'],
  alwaysRefreshOnActivate: true,
  load: () => {
    void loadClients();
  },
});
</script>
