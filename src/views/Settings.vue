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
        enter-active-class="transition-[opacity,transform] duration-150 ease-out-expo motion-reduce:transition-none"
        enter-from-class="opacity-0 translate-y-1 motion-reduce:translate-y-0"
        enter-to-class="opacity-100 translate-y-0"
        leave-active-class="transition-[opacity,transform] duration-100 motion-reduce:transition-none"
        leave-from-class="opacity-100 translate-y-0"
        leave-to-class="opacity-0 translate-y-1 motion-reduce:translate-y-0"
        mode="out-in"
      >
        <component :is="activeComponent" :key="currentTab" />
      </Transition>
    </div>

    <ConfirmDialog
      v-model="showUnsavedConfirm"
      type="warning"
      :title="confirmDialogTitle"
      :message="confirmDialogMessage"
      :confirm-text="confirmDialogActionText"
      :cancel-text="t('common.cancel', '取消')"
      @confirm="handleUnsavedConfirm"
      @cancel="handleUnsavedCancel"
    />
  </SettingsLayout>
</template>

<script setup>
import { ref, computed, watch, onUnmounted, defineAsyncComponent } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useKeepAliveRouteQuery } from '@/composables/useRouteQueryScope';
import { provideSettingsDirtyRegistry } from '@/composables/useSettingsForm';

import SettingsLayout from '@/components/settings/SettingsLayout.vue';
import SettingsSidebar from '@/components/settings/SettingsSidebar.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';

// 全部 6 个设置 Tab 按需异步代码分割，首进 /admin/settings 仅下载当前激活 Tab
const BackupSettings = defineAsyncComponent(
  () => import('@/components/settings/tabs/BackupSettings.vue')
);
const AISettings = defineAsyncComponent(
  () => import('@/components/settings/tabs/AISettings.vue')
);
const WatermarkSettings = defineAsyncComponent(
  () => import('@/components/settings/tabs/WatermarkSettings.vue')
);
const PrintTemplateSettings = defineAsyncComponent(
  () => import('@/components/settings/tabs/PrintTemplateSettings.vue')
);
const NotificationSettings = defineAsyncComponent(
  () => import('@/components/settings/tabs/NotificationSettings.vue')
);
const WebhookSettings = defineAsyncComponent(
  () => import('@/components/settings/tabs/WebhookSettings.vue')
);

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
const confirmMode = ref('tab'); // 'tab' | 'leave'
const showUnsavedConfirm = ref(false);
let pendingLeaveResolver = null;

const resolvePendingLeave = (allowed) => {
  if (typeof pendingLeaveResolver === 'function') {
    const resolver = pendingLeaveResolver;
    pendingLeaveResolver = null;
    resolver(allowed);
  }
};

const confirmDialogTitle = computed(() => t('common.confirm', '确认'));
const confirmDialogMessage = computed(() =>
  confirmMode.value === 'leave'
    ? t(
        'settings.unsavedLeaveConfirm',
        '当前设置页有未保存的更改，离开页面将丢失这些改动。确定要离开吗？'
      )
    : t(
        'settings.unsavedSwitchConfirm',
        '当前设置页有未保存的更改，切换页签将丢失这些改动。确定要继续吗？'
      )
);
const confirmDialogActionText = computed(() =>
  confirmMode.value === 'leave'
    ? t('settings.discardAndLeave', '放弃并离开')
    : t('settings.discardAndSwitch', '放弃并切换')
);

const requestTabSwitch = (nextTab) => {
  if (!isValidTab(nextTab) || nextTab === currentTab.value) return;
  if (dirtyRegistry.hasDirty.value) {
    resolvePendingLeave(false);
    confirmMode.value = 'tab';
    pendingTab.value = nextTab;
    showUnsavedConfirm.value = true;
    return;
  }
  currentTab.value = nextTab;
};

const handleUnsavedConfirm = () => {
  showUnsavedConfirm.value = false;
  if (confirmMode.value === 'leave') {
    resolvePendingLeave(true);
    return;
  }
  if (pendingTab.value && isValidTab(pendingTab.value)) {
    currentTab.value = pendingTab.value;
  }
  pendingTab.value = '';
};

const handleUnsavedCancel = () => {
  showUnsavedConfirm.value = false;
  pendingTab.value = '';
  resolvePendingLeave(false);
};

// 若用户经由遮罩点击或 Esc 关闭弹窗，同样安全取消待决的路由离开/页签切换
watch(showUnsavedConfirm, (open) => {
  if (!open) {
    pendingTab.value = '';
    resolvePendingLeave(false);
  }
});

onUnmounted(() => {
  resolvePendingLeave(false);
});

const routeQueryScope = useKeepAliveRouteQuery({
  routePath: '/admin/settings',
  route,
  router,
});

// SOTA: Keep-Alive 双锁双向同步 ?tab=（失活或跨路由时不消费也不覆写其他页面 query）
routeQueryScope.syncQueryRef('tab', currentTab, {
  immediate: true,
  validate: isValidTab,
  writeToUrl: true,
  clearWhenEmpty: false,
});

// 仅在真实路由上下文中挂载离开守卫：使用 async Promise 复用内置 ConfirmDialog，彻底消灭阻塞式 window.confirm
if (route && router) {
  onBeforeRouteLeave(async () => {
    if (!dirtyRegistry.hasDirty.value) return true;
    resolvePendingLeave(false);
    confirmMode.value = 'leave';
    pendingTab.value = '';
    showUnsavedConfirm.value = true;
    return new Promise((resolve) => {
      pendingLeaveResolver = resolve;
    });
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
