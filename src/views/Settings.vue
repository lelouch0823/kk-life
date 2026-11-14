<template>
  <SettingsLayout :title="activeTitle" :description="activeDescription">
    <template #sidebar>
      <SettingsSidebar v-model:current-tab="currentTab" :items="navigationItems" />
    </template>

    <Transition
      enter-active-class="transition duration-250 ease-out-expo delay-100"
      enter-from-class="opacity-0 translate-y-2"
      enter-to-class="opacity-100 translate-y-0"
      leave-active-class="transition duration-150"
      leave-from-class="opacity-100 translate-y-0"
      leave-to-class="opacity-0 translate-y-2"
      mode="out-in"
    >
      <component :is="activeComponent" :key="currentTab" />
    </Transition>
  </SettingsLayout>
</template>

<script setup>
import { ref, computed, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';

import SettingsLayout from '@/components/settings/SettingsLayout.vue';
import SettingsSidebar from '@/components/settings/SettingsSidebar.vue';
import BackupSettings from '@/components/settings/tabs/BackupSettings.vue';
import AISettings from '@/components/settings/tabs/AISettings.vue';
import WatermarkSettings from '@/components/settings/tabs/WatermarkSettings.vue';
import PrintTemplateSettings from '@/components/settings/tabs/PrintTemplateSettings.vue';
import NotificationSettings from '@/components/settings/tabs/NotificationSettings.vue';
import WebhookSettings from '@/components/settings/tabs/WebhookSettings.vue';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

const tabs = {
  ai: AISettings,
  watermark: WatermarkSettings,
  printTemplate: PrintTemplateSettings,
  notifications: NotificationSettings,
  webhooks: WebhookSettings,
  backups: BackupSettings,
};

// 页签状态同步到 ?tab=：刷新/分享链接能恢复到对应页签。
// route/router 可能缺省（独立挂载场景），做空值防御；
// tabs 需先于 initialTab 声明（合法性校验依赖它）
const initialTab =
  typeof route?.query?.tab === 'string' && Object.hasOwn(tabs, route.query.tab)
    ? route.query.tab
    : 'ai';
const currentTab = ref(initialTab);

watch(currentTab, (tab) => {
  router?.replace({ query: { ...route?.query, tab } });
});

// Computes dynamic title and description based on current tab
const activeTitle = computed(() => {
  if (currentTab.value === 'ai') return t('settings.ai.title', 'AI Configuration');
  if (currentTab.value === 'watermark') return t('settings.watermark.title', 'Watermark Settings');
  if (currentTab.value === 'printTemplate')
    return t('settings.printTemplate.title', 'Print Template');
  if (currentTab.value === 'notifications')
    return t('settings.notifications.title', 'Notification Channels');
  if (currentTab.value === 'webhooks') return t('settings.webhooks.title', 'Webhook Management');
  if (currentTab.value === 'backups') return t('settings.backup.title', 'System Backups');
  return t('settings.title', 'System Settings');
});

const activeDescription = computed(() => {
  if (currentTab.value === 'ai')
    return t(
      'settings.ai.description',
      'Manage API keys and model preferences for the AI assistant.'
    );
  if (currentTab.value === 'watermark')
    return t(
      'settings.watermark.description',
      'Configure global text watermark applied to uploaded images.'
    );
  if (currentTab.value === 'printTemplate')
    return t(
      'settings.printTemplate.description',
      'Configure company branding and layout for printed documents and PDF exports.'
    );
  if (currentTab.value === 'notifications')
    return t(
      'settings.notifications.description',
      'Configure WeChat, DingTalk, and other webhook notification channels.'
    );
  if (currentTab.value === 'webhooks')
    return t(
      'settings.webhooks.description',
      'Manage external webhook endpoints and view delivery logs.'
    );
  if (currentTab.value === 'backups')
    return t(
      'settings.backup.description',
      'Create and download full system backups including database and stored files.'
    );
  return t(
    'settings.subtitle',
    'Manage your application preferences, AI configurations, and system backups.'
  );
});

const navigationItems = computed(() => [
  {
    id: 'ai',
    label: t('settings.ai.title', 'AI Configuration'),
    icon: 'sparkles',
  },
  {
    id: 'watermark',
    label: t('settings.watermark.title', 'Watermark'),
    icon: 'photo',
    badge: t('common.badgeNew', 'New'),
  },
  {
    id: 'printTemplate',
    label: t('settings.printTemplate.title', 'Print Template'),
    icon: 'document-text',
  },
  {
    id: 'notifications',
    label: t('settings.notifications.title', 'Notification Channels'),
    icon: 'bell',
    badge: t('common.badgeNew', 'New'),
  },
  {
    id: 'webhooks',
    label: t('settings.webhooks.title', 'Webhook Management'),
    icon: 'globe-alt',
  },
  {
    id: 'backups',
    label: t('settings.backup.title', 'System Backups'),
    icon: 'cloud-arrow-up',
  },
]);

const activeComponent = computed(() => tabs[currentTab.value] || AISettings);
</script>
