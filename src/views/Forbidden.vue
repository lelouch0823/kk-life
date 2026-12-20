<template>
  <div class="flex min-h-dvh w-full flex-col items-center justify-center bg-(--bg-page) px-4 py-8">
    <div class="w-full max-w-3xl space-y-4">
      <PermissionDeniedState
        :title="t('common.forbidden.title')"
        :description="t('common.forbidden.description')"
        :reason="reasonText"
        :show-retry="false"
        :show-home="!needsSwitchAccount"
        :home-to="homeTo"
        :home-text="homeText"
      />
      <div v-if="needsSwitchAccount" class="flex justify-center">
        <AppButton
          variant="primary"
          :loading="switchingAccount"
          :text="t('auth.switchAccountLogout', '切换其他账号登录')"
          @click="handleSwitchAccount"
        />
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import AppButton from '@/components/ui/AppButton.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const { isAuthenticated, defaultHome, canAccessAdmin, canAccessSales, logout } = useAuth();
const switchingAccount = ref(false);

const homeTo = computed(() => {
  if (!isAuthenticated.value) return '/login';
  if (
    defaultHome.value &&
    defaultHome.value !== '/forbidden' &&
    defaultHome.value !== '/admin/forbidden'
  ) {
    return defaultHome.value;
  }
  if (canAccessAdmin.value) return '/admin/dashboard';
  if (canAccessSales.value) return '/sales';
  return '/login';
});

const needsSwitchAccount = computed(
  () => isAuthenticated.value && homeTo.value === '/login'
);

const homeText = computed(() =>
  homeTo.value === '/login'
    ? t('auth.switchAccountLogout', '切换其他账号登录')
    : t('common.forbidden.backToDashboard')
);

const reasonText = computed(() => {
  const permission = route.query?.permission;
  if (typeof permission === 'string' && permission.trim()) {
    return t('common.forbidden.reason', { permission });
  }
  return '';
});

const handleSwitchAccount = async () => {
  if (switchingAccount.value) return;
  switchingAccount.value = true;
  try {
    await logout?.();
  } finally {
    switchingAccount.value = false;
    await router.replace('/login');
  }
};
</script>
