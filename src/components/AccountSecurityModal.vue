<template>
  <Modal
    :model-value="modelValue"
    :title="t('auth.accountSecurityTitle', '账号与设备安全')"
    size="md"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <div class="space-y-5">
      <!-- 分段页签 -->
      <div class="grid grid-cols-2 gap-1 rounded-xl border border-(--border-color) bg-(--bg-muted) p-1">
        <AppButton
          type="button"
          variant="ghost"
          size="sm"
          block
          class="!min-h-10 !rounded-lg text-sm font-medium"
          :class="
            activeTab === 'password'
              ? '!bg-(--bg-card) !text-(--text-main) shadow-xs'
              : '!text-(--text-secondary) hover:!text-(--text-main)'
          "
          @click="activeTab = 'password'"
        >
          {{ t('auth.tabChangePassword', '修改密码') }}
        </AppButton>
        <AppButton
          type="button"
          variant="ghost"
          size="sm"
          block
          class="!min-h-10 !rounded-lg text-sm font-medium"
          :class="
            activeTab === 'sessions'
              ? '!bg-(--bg-card) !text-(--text-main) shadow-xs'
              : '!text-(--text-secondary) hover:!text-(--text-main)'
          "
          @click="switchToSessions"
        >
          {{ t('auth.tabActiveDevices', '登录设备') }}
          <span
            v-if="sessions.length > 0"
            class="ml-1 inline-flex items-center justify-center rounded-full bg-(--color-primary-bg) px-1.5 py-0.5 text-[11px] font-semibold text-primary"
          >
            {{ sessions.length }}
          </span>
        </AppButton>
      </div>

      <!-- Tab 1: 修改密码 -->
      <form v-if="activeTab === 'password'" class="space-y-4" @submit.prevent="handleChangePassword">
        <p class="text-xs leading-relaxed text-(--text-secondary)">
          {{
            t(
              'auth.changePasswordKeepCurrentHint',
              '修改密码后当前设备将保持登录，其他已登录设备会自动强制下线。'
            )
          }}
        </p>

        <AppInput
          v-model="currentPassword"
          :label="t('auth.currentPassword', '当前密码')"
          type="password"
          required
          autocomplete="current-password"
          :placeholder="t('auth.currentPasswordPlaceholder', '请输入当前密码')"
        />

        <AppInput
          v-model="newPassword"
          :label="t('auth.newPassword', '新密码')"
          type="password"
          required
          autocomplete="new-password"
          :placeholder="t('auth.newPasswordPlaceholder', '至少 6 位，区分大小写')"
        />

        <AppInput
          v-model="confirmPassword"
          :label="t('auth.confirmNewPassword', '确认新密码')"
          type="password"
          required
          autocomplete="new-password"
          :placeholder="t('auth.confirmNewPasswordPlaceholder', '请再次输入新密码')"
        />

        <div
          v-if="passwordError"
          role="alert"
          aria-live="assertive"
          class="flex items-center gap-2 rounded-lg bg-(--color-danger-bg) px-3 py-2 text-xs text-(--color-danger-text)"
        >
          <AppIcon name="exclamation-triangle" class="size-4 shrink-0" />
          <span>{{ passwordError }}</span>
        </div>

        <div class="flex justify-end gap-2 pt-2">
          <AppButton
            type="button"
            variant="ghost"
            @click="$emit('update:modelValue', false)"
          >
            {{ t('common.cancel', '取消') }}
          </AppButton>
          <AppButton
            type="submit"
            variant="primary"
            :loading="savingPassword"
            :disabled="savingPassword"
          >
            {{ t('auth.saveNewPassword', '保存新密码') }}
          </AppButton>
        </div>
      </form>

      <!-- Tab 2: 活跃登录设备 -->
      <div v-else class="space-y-3">
        <div class="flex items-center justify-between gap-2">
          <p class="text-xs text-(--text-secondary)">
            {{ t('auth.activeDevicesHint', '以下为当前账号处于活跃状态的登录设备：') }}
          </p>
          <AppButton
            variant="ghost"
            size="sm"
            :loading="loadingSessions"
            @click="loadSessions"
          >
            <template #icon-left>
              <AppIcon name="arrow-path" class="size-4" />
            </template>
            {{ t('common.refresh', '刷新') }}
          </AppButton>
        </div>

        <div
          v-if="loadingSessions && sessions.length === 0"
          class="flex items-center justify-center py-8 text-sm text-(--text-muted)"
        >
          <AppIcon name="spinner" class="mr-2 size-4 animate-spin" />
          {{ t('common.loading', '加载中...') }}
        </div>

        <div
          v-else-if="sessionsError"
          class="flex items-center justify-between gap-2 rounded-lg border border-(--border-danger) bg-(--color-danger-bg) px-3 py-2 text-xs text-(--color-danger-text)"
        >
          <span>{{ sessionsError }}</span>
          <AppButton variant="ghost" size="sm" @click="loadSessions">
            {{ t('common.retry', '重试') }}
          </AppButton>
        </div>

        <div
          v-else-if="sessions.length === 0"
          class="rounded-xl border border-dashed border-(--border-color) py-8 text-center text-sm text-(--text-muted)"
        >
          {{ t('auth.noActiveDevices', '暂无活跃设备记录') }}
        </div>

        <div
          v-else
          class="divide-y divide-(--border-color) overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-card)"
        >
          <div
            v-for="session in sessions"
            :key="session.id"
            class="flex items-center justify-between gap-3 px-4 py-3"
          >
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="truncate text-sm font-medium text-(--text-main)">
                  {{ session.deviceLabel || t('auth.unknownDevice', '未知设备') }}
                </span>
                <span
                  v-if="session.isCurrent"
                  class="inline-flex items-center rounded-full bg-(--color-success-bg) px-2 py-0.5 text-[11px] font-medium text-(--color-success-text)"
                >
                  {{ t('auth.currentDevice', '当前设备') }}
                </span>
              </div>
              <div class="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-(--text-muted)">
                <span v-if="session.ipAddress">IP: {{ session.ipAddress }}</span>
                <span>{{ formatTime(session.lastUsedAt || session.createdAt) }}</span>
              </div>
            </div>
            <AppButton
              variant="ghost"
              size="sm"
              class="shrink-0 text-(--color-danger-text) hover:bg-(--color-danger-bg)"
              :loading="revokingId === session.id"
              :disabled="revokingId !== ''"
              @click="handleRevokeSession(session)"
            >
              {{ session.isCurrent ? t('auth.logout', '退出') : t('auth.kickDevice', '下线') }}
            </AppButton>
          </div>
        </div>

        <div class="flex items-center justify-between border-t border-(--border-color) pt-3">
          <AppButton
            variant="danger"
            size="sm"
            :loading="loggingOutAll"
            :disabled="loggingOutAll"
            @click="handleLogoutAll"
          >
            {{ t('auth.logoutAllDevices', '全部设备退出登录') }}
          </AppButton>
          <AppButton variant="ghost" size="sm" @click="$emit('update:modelValue', false)">
            {{ t('common.close', '关闭') }}
          </AppButton>
        </div>
      </div>
    </div>
  </Modal>
</template>

<script setup>
import { ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useAuth } from '@/composables/useAuth';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { extractErrorMessage } from '@/utils/api-helpers';
import { formatDate } from '@/utils/formatters';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  initialTab: { type: String, default: 'password' },
});

const emit = defineEmits(['update:modelValue']);

const router = useRouter();
const { t } = useI18n();
const { addToast } = useToast();
const { currentUser, changePassword, listOwnSessions, revokeOwnSession, logoutAll } = useAuth();

const activeTab = ref(props.initialTab);
const currentPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const passwordError = ref('');
const savingPassword = ref(false);

const sessions = ref([]);
const sessionsError = ref('');
const loadingSessions = ref(false);
const revokingId = ref('');
const loggingOutAll = ref(false);
let sessionsReqId = 0;

const formatTime = (ts) => formatDate(ts);

const loadSessions = async () => {
  const reqId = ++sessionsReqId;
  loadingSessions.value = true;
  sessionsError.value = '';
  try {
    const list = await listOwnSessions();
    if (reqId !== sessionsReqId) return;
    sessions.value = list;
  } catch (err) {
    if (reqId !== sessionsReqId) return;
    console.error('Failed to load sessions:', err);
    sessionsError.value = t('common.loadFailed', '加载失败');
  } finally {
    if (reqId === sessionsReqId) {
      loadingSessions.value = false;
    }
  }
};

const switchToSessions = () => {
  activeTab.value = 'sessions';
  void loadSessions();
};

watch(
  () => currentUser.value?.id,
  () => {
    sessions.value = [];
    sessionsError.value = '';
  }
);

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      activeTab.value = props.initialTab || 'password';
      currentPassword.value = '';
      newPassword.value = '';
      confirmPassword.value = '';
      passwordError.value = '';
      sessionsError.value = '';
      if (activeTab.value === 'sessions') {
        void loadSessions();
      }
    }
  }
);

const handleChangePassword = async () => {
  if (savingPassword.value) return;
  passwordError.value = '';
  if (newPassword.value.length < 6) {
    passwordError.value = t('auth.passwordMinLength', '新密码长度至少需要 6 位');
    return;
  }
  if (newPassword.value !== confirmPassword.value) {
    passwordError.value = t('auth.passwordMismatch', '两次输入的新密码不一致');
    return;
  }
  if (newPassword.value === currentPassword.value) {
    passwordError.value = t('auth.passwordSameAsCurrent', '新密码不能与当前密码相同');
    return;
  }

  savingPassword.value = true;
  try {
    await changePassword(currentPassword.value, newPassword.value);
    addToast({
      message: t('auth.changePasswordSuccess', '密码修改成功，其他设备已自动下线'),
      type: 'success',
    });
    currentPassword.value = '';
    newPassword.value = '';
    confirmPassword.value = '';
    emit('update:modelValue', false);
  } catch (err) {
    passwordError.value = extractErrorMessage(
      err,
      t('auth.changePasswordFailed', '修改密码失败，请检查当前密码是否正确')
    );
  } finally {
    savingPassword.value = false;
  }
};

const handleRevokeSession = async (session) => {
  revokingId.value = session.id;
  try {
    await revokeOwnSession(session.id);
    addToast({ message: t('auth.deviceRevoked', '设备已强制下线'), type: 'success' });
    if (session.isCurrent) {
      emit('update:modelValue', false);
      await router.replace('/login');
      return;
    }
    sessions.value = sessions.value.filter((item) => item.id !== session.id);
  } catch (err) {
    addToast({
      message: extractErrorMessage(err, t('common.operationFailed', '操作失败')),
      type: 'error',
    });
  } finally {
    revokingId.value = '';
  }
};

const handleLogoutAll = async () => {
  if (loggingOutAll.value) return;
  loggingOutAll.value = true;
  try {
    const res = await logoutAll();
    if (res && res.ok === false) {
      addToast({
        message: t('auth.logoutLocalOnly', '服务端退出请求未送达，已安全清理本地会话'),
        type: 'warning',
      });
    }
    emit('update:modelValue', false);
    await router.replace('/login');
  } catch (err) {
    addToast({
      message: extractErrorMessage(err, t('common.operationFailed', '操作失败')),
      type: 'error',
    });
  } finally {
    loggingOutAll.value = false;
  }
};
</script>
