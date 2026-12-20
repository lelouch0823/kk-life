<template>
  <div
    class="bg-pattern flex min-h-dvh items-center justify-center bg-(--bg-page) p-4 font-sans text-(--text-main) antialiased"
  >
    <div class="w-full max-w-md">
      <div
        class="shadow-glass overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card)/95 ring-1 ring-(--border-color)/50 backdrop-blur-xl"
      >
        <div class="px-8 pt-10 pb-6 text-center">
          <div class="mx-auto mb-5 flex justify-center">
            <BrandLogo variant="tile" size="lg" :decorative="false" class="rounded-2xl shadow-lg" />
          </div>
          <h1 class="mb-2 text-xl font-bold text-(--text-main)">
            {{ t('auth.changePasswordTitle', '请先修改登录密码') }}
          </h1>
          <p class="text-sm text-(--text-secondary)">
            {{
              t(
                'auth.changePasswordSubtitle',
                '检测到首次登录或密码已被管理员重置，为保障账号安全，请设置新的个人密码'
              )
            }}
          </p>
        </div>

        <form class="space-y-4 px-8 pb-8" @submit.prevent="handleSubmit">
          <AppInput
            v-model="currentPassword"
            :label="t('auth.currentPassword', '当前密码')"
            :type="showCurrent ? 'text' : 'password'"
            required
            autocomplete="current-password"
            :placeholder="t('auth.currentPasswordPlaceholder', '请输入当前密码或初始密码')"
          >
            <template #prepend>
              <AppIcon name="lock-closed" class="size-5" />
            </template>
            <template #append>
              <AppButton
                variant="ghost"
                :aria-label="showCurrent ? t('auth.hidePassword') : t('auth.showPassword')"
                class="!h-auto !p-1.5 text-(--text-muted) hover:bg-transparent hover:text-primary"
                @click="showCurrent = !showCurrent"
              >
                <template #icon-left>
                  <AppIcon :name="showCurrent ? 'eye-slash' : 'eye'" class="size-5" />
                </template>
              </AppButton>
            </template>
          </AppInput>

          <AppInput
            v-model="newPassword"
            :label="t('auth.newPassword', '新密码')"
            :type="showNew ? 'text' : 'password'"
            required
            autocomplete="new-password"
            :placeholder="t('auth.newPasswordPlaceholder', '至少 6 位，区分大小写')"
          >
            <template #prepend>
              <AppIcon name="key" class="size-5" />
            </template>
            <template #append>
              <AppButton
                variant="ghost"
                :aria-label="showNew ? t('auth.hidePassword') : t('auth.showPassword')"
                class="!h-auto !p-1.5 text-(--text-muted) hover:bg-transparent hover:text-primary"
                @click="showNew = !showNew"
              >
                <template #icon-left>
                  <AppIcon :name="showNew ? 'eye-slash' : 'eye'" class="size-5" />
                </template>
              </AppButton>
            </template>
          </AppInput>

          <AppInput
            v-model="confirmPassword"
            :label="t('auth.confirmNewPassword', '确认新密码')"
            :type="showNew ? 'text' : 'password'"
            required
            autocomplete="new-password"
            :placeholder="t('auth.confirmNewPasswordPlaceholder', '请再次输入新密码')"
          >
            <template #prepend>
              <AppIcon name="check-circle" class="size-5" />
            </template>
          </AppInput>

          <div
            v-if="error"
            role="alert"
            aria-live="assertive"
            class="flex items-center gap-2 rounded-lg bg-(--color-danger-bg) px-3 py-2 text-sm text-(--color-danger-text)"
          >
            <AppIcon name="exclamation-triangle" class="size-4 shrink-0" />
            <span>{{ error }}</span>
          </div>

          <div class="pt-2">
            <AppButton
              type="submit"
              variant="primary"
              block
              size="lg"
              :loading="submitting"
              :disabled="submitting"
              :text="
                submitting
                  ? t('auth.savingPassword', '正在保存...')
                  : t('auth.confirmChangePassword', '确认修改并进入工作台')
              "
            />
          </div>

          <div class="pt-1 text-center">
            <AppButton
              type="button"
              variant="ghost"
              size="sm"
              class="text-(--text-secondary)"
              :loading="loggingOut"
              :disabled="loggingOut || submitting"
              @click="handleLogout"
            >
              {{ t('auth.switchAccountLogout', '切换其他账号登录') }}
            </AppButton>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuth } from '@/composables/useAuth';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { extractErrorMessage } from '@/utils/api-helpers';
import AppButton from '@/components/ui/AppButton.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import BrandLogo from '@/components/ui/BrandLogo.vue';

const router = useRouter();
const { t } = useI18n();
const { addToast } = useToast();
const { changePassword, logout, defaultHome, canAccessAdmin, canAccessSales } = useAuth();

const currentPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const showCurrent = ref(false);
const showNew = ref(false);
const submitting = ref(false);
const loggingOut = ref(false);
const error = ref('');

const resolvePostPasswordHome = () => {
  if (defaultHome.value && defaultHome.value !== '/change-password') {
    return defaultHome.value;
  }
  if (canAccessAdmin.value) return '/admin/dashboard';
  if (canAccessSales.value) return '/sales';
  return '/admin/forbidden';
};

const handleSubmit = async () => {
  if (submitting.value) return;
  error.value = '';

  if (!currentPassword.value || !newPassword.value) {
    error.value = t('auth.passwordFieldsRequired', '请完整填写当前密码和新密码');
    return;
  }
  if (newPassword.value.length < 6) {
    error.value = t('auth.passwordMinLength', '新密码长度至少需要 6 位');
    return;
  }
  if (newPassword.value !== confirmPassword.value) {
    error.value = t('auth.passwordMismatch', '两次输入的新密码不一致');
    return;
  }
  if (newPassword.value === currentPassword.value) {
    error.value = t('auth.passwordSameAsCurrent', '新密码不能与当前密码相同');
    return;
  }

  submitting.value = true;
  try {
    await changePassword(currentPassword.value, newPassword.value);
    addToast({
      message: t('auth.changePasswordSuccess', '密码修改成功，其他设备已自动下线'),
      type: 'success',
    });
    const target = resolvePostPasswordHome();
    await router.replace(target);
  } catch (err) {
    const msg = extractErrorMessage(
      err,
      t('auth.changePasswordFailed', '修改密码失败，请检查当前密码是否正确')
    );
    error.value = msg;
    addToast({ message: msg, type: 'error' });
  } finally {
    submitting.value = false;
  }
};

const handleLogout = async () => {
  if (loggingOut.value) return;
  loggingOut.value = true;
  try {
    await logout();
    await router.replace('/login');
  } finally {
    loggingOut.value = false;
  }
};
</script>

<style scoped>
.bg-pattern {
  background-image:
    radial-gradient(ellipse at 30% 20%, var(--color-primary-bg) 0%, transparent 60%),
    radial-gradient(ellipse at 70% 80%, var(--color-info-bg) 0%, transparent 60%);
}
</style>
