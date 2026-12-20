<template>
  <div class="flex min-h-[70dvh] w-full items-center justify-center bg-(--bg-page) px-4">
    <EmptyState
      icon="search"
      :title="t('common.pageNotFound')"
      :description="t('common.pageNotFoundDesc')"
    >
      <template #action>
        <AppButton variant="primary" :text="t('common.backHome')" @click="goHome">
          <template #icon-left>
            <AppIcon name="home" class="size-4" />
          </template>
        </AppButton>
      </template>
    </EmptyState>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { useRouter } from 'vue-router';
import EmptyState from '@/components/ui/EmptyState.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';

const router = useRouter();
const { t } = useI18n();
const { isAuthenticated, defaultHome, canAccessAdmin, canAccessSales } = useAuth();

const homePath = computed(() => {
  if (!isAuthenticated.value) return '/login';
  if (defaultHome.value && defaultHome.value !== '/admin/forbidden') {
    return defaultHome.value;
  }
  if (canAccessAdmin.value) return '/admin/dashboard';
  if (canAccessSales.value) return '/sales';
  return '/login';
});

const goHome = () => {
  void router.push(homePath.value);
};
</script>
