<template>
  <div class="flex min-h-[70vh] w-full items-center justify-center bg-(--bg-page) px-4">
    <EmptyState
      icon="search"
      :title="t('common.pageNotFound')"
      :description="t('common.pageNotFoundDesc')"
    >
      <template #action>
        <!-- 该页只在已登录状态下渲染（未登录在路由守卫被送去 /login），
             指向 dashboard 而非 /（/ 会再次被弹回登录页形成绕路） -->
        <router-link to="/admin/dashboard">
          <AppButton variant="primary" :text="t('common.backHome')">
            <template #icon-left>
              <AppIcon name="home" class="size-4" />
            </template>
          </AppButton>
        </router-link>
      </template>
    </EmptyState>
  </div>
</template>

<script setup>
import EmptyState from '@/components/ui/EmptyState.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { useI18n } from '@/composables/useI18n';

const { t } = useI18n();
</script>
