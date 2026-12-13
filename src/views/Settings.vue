<template>
  <SettingsLayout :title="activeTitle" :description="activeDescription">
    <template #sidebar>
      <SettingsSidebar
        :current-tab="currentTab"
        :items="navigationItems"
        @update:current-tab="requestTabSwitch"
      />
    </template>

    <div :id="`settings-panel-${currentTab}`" role="tabpanel" :aria-labelledby="`settings-tab-${currentTab}`">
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
    </div>

    <ConfirmDialog
      v-model="showUnsavedConfirm"
      type="warning"
      :title="t('common.confirm', '确认切换')"
      :message="
        t(
          'settings.unsavedSwitchConfirm',
          '当前设置页有未保存的更改，切换页签将丢失这些改动。确定要继续吗？'
        )
      "
      :confirm-text="t('settings.discardAndSwitch', '放弃并切换')"
      :cancel-text="t('common.cancel', '取消')"
      @confirm="confirmPendingTabSwitch"
      @cancel="cancelPendingTabSwitch"
    />
  </SettingsLayout>
</template>

<script setup>
import { ref, computed, watch } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { provideSettingsDirtyRegistry } from '@/composables/useSettingsForm';

import SettingsLayout from '@/components/settings/SettingsLayout.vue';
import SettingsSidebar from '@/components/settings/SettingsSidebar.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import BackupSettings from '@/components/settings/tabs/BackupSettings.vue';
import AISettings from '@/components/settings/tabs/AISettings.vue';
import WatermarkSettings from '@/components/settings/tabs/WatermarkSettings.vue';
import PrintTemplateSettings from '@/components/settings/tabs/PrintTemplateSettings.vue';
import NotificationSettings from '@/components/settings/tabs/NotificationSettings.vue';
import WebhookSettings from '@/components/settings/tabs/WebhookSettings.vue';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const dirtyRegistry = provideSettingsDirtyRegistry();

const tabs = {
  ai: AISettings,
  watermark: WatermarkSettings,
  printTemplate: PrintTemplateSettings,
  notifications: NotificationSettings,
  webhooks: WebhookSettings,
  backups: BackupSettings,
};

const isValidTab = (tab) => typeof tab === 'string' && Object.hasOwn(tabs, tab);

const initialTab = isValidTab(route?.query?.tab) ? route.query.tab : 'ai';
const currentTab = ref(initialTab);
const pendingTab = ref('');
const showUnsavedConfirm = ref(false);

const requestTabSwitch = (nextTab) => {
  if (!isValidTab(nextTab) || nextTab === currentTab.value) return;
  if (dirtyRegistry.hasDirty.value) {
    pendingTab.value = nextTab;
    showUnsavedConfirm.value = true;
    return;
  }
  currentTab.value = nextTab;
};

const confirmPendingTabSwitch = () => {
  showUnsavedConfirm.value = false;
  if (pendingTab.value && isValidTab(pendingTab.value)) {
    currentTab.value = pendingTab.value;
  }
  pendingTab.value = '';
};

const cancelPendingTabSwitch = () => {
  showUnsavedConfirm.value = false;
  pendingTab.value = '';
};

watch(currentTab, (tab) => {
  if (route?.query?.tab === tab) return;
  router?.replace({ query: { ...route?.query, tab } });
});

// 双向同步 URL ?tab=（支持浏览器前进/后退及外部深链切换）
watch(
  () => route?.query?.tab,
  (tab) => {
    if (!isValidTab(tab) || tab === currentTab.value) return;
    currentTab.value = tab;
  }
);

// 仅在真实路由上下文中挂载离开守卫（避免独立单元测试无 router 时报错）
if (route && router) {
  onBeforeRouteLeave(() => {
    if (!dirtyRegistry.hasDirty.value) return true;
    return window.confirm(
      t(
        'settings.unsavedLeaveConfirm',
        '当前设置页有未保存的更改，离开页面将丢失这些改动。确定要离开吗？'
      )
    );
  });
}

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
    icon: 'globe',
  },
  {
    id: 'backups',
    label: t('settings.backup.title', 'System Backups'),
    icon: 'cloud-arrow-up',
  },
]);

const activeComponent = computed(() => tabs[currentTab.value] || AISettings);
</script>
