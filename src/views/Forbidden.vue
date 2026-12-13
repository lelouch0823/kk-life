<template>
  <div class="flex min-h-[60vh] items-center justify-center px-4 py-8">
    <PermissionDeniedState
      :title="t('common.forbidden.title')"
      :description="t('common.forbidden.description')"
      :reason="reasonText"
      :show-retry="false"
      :show-home="true"
      :home-to="homeTo"
      :home-text="homeText"
    />
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';

const { t } = useI18n();
const route = useRoute();
const { isAuthenticated, defaultHome, canAccessAdmin, canAccessSales } = useAuth();

const homeTo = computed(() => {
  if (!isAuthenticated.value) return '/login';
  if (defaultHome.value && defaultHome.value !== '/admin/forbidden') {
    return defaultHome.value;
  }
  if (canAccessAdmin.value) return '/admin/dashboard';
  if (canAccessSales.value) return '/sales';
  return '/login';
});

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
</script>
