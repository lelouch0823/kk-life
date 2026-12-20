<template>
  <ManagementListShell
    :title="t('reminders.title', '提醒中心')"
    :description="t('reminders.description', '集中处理待跟进、待确认和系统提醒事项。')"
  >
    <div v-if="isPermissionDenied" class="flex flex-1 items-center justify-center py-12">
      <PermissionDeniedState
        :title="t('reminders.permissionTitle', '提醒中心权限不足')"
        :description="
          permissionReason ||
          t('reminders.permissionDesc', '当前账号没有 notifications:read 权限。')
        "
        required-permission="notifications:read"
      />
    </div>

    <div v-else class="space-y-4">
      <div
        class="flex flex-col gap-3 rounded-2xl border border-(--border-color) bg-(--bg-card) p-4 sm:flex-row sm:items-center sm:justify-between"
      >
        <div class="flex items-center gap-3">
          <StatusBadge variant="warning">
            {{ unreadCountValue }}
          </StatusBadge>
          <div>
            <div class="text-sm font-medium text-(--text-main)">
              {{ t('reminders.unreadCount', '未处理提醒') }}
            </div>
            <div class="text-xs text-(--text-secondary)">
              {{ t('reminders.unreadHint', '已读表示当前提醒已被查看，不会改写原业务事实。') }}
            </div>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <!-- 全部 / 未读筛选（统一接入 SegmentedControl 原语） -->
          <SegmentedControl
            v-model="readFilter"
            size="sm"
            :options="readFilterOptions"
            :aria-label="t('reminders.title', '提醒中心')"
          />
          <AppButton
            variant="secondary"
            size="md"
            :text="t('common.refresh')"
            :disabled="isLoading"
            @click="fetchNotifications"
          />
          <AppButton
            v-if="canWriteNotifications"
            variant="primary"
            size="md"
            :text="t('reminders.markAllRead', '全部标记已读')"
            :loading="markingAll"
            :disabled="isLoading || markingAll || unreadCountValue <= 0"
            @click="handleMarkAllAsRead"
          />
        </div>
      </div>

      <!-- 加载失败：错误态 + 重试 -->
      <div
        v-if="!isPermissionDenied && loadErrorValue && notificationsList.length === 0"
        class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-8"
      >
        <EmptyState
          tone="danger"
          :title="t('common.error.network_error')"
          :description="loadErrorValue"
        >
          <template #action>
            <AppButton
              variant="secondary"
              :text="t('common.action.retry')"
              :disabled="isLoading"
              @click="fetchNotifications"
            />
          </template>
        </EmptyState>
      </div>

      <!-- 加载中骨架 -->
      <div v-else-if="isLoading && notificationsList.length === 0" class="space-y-3">
        <Skeleton v-for="i in 4" :key="i" class="h-24 rounded-2xl" />
      </div>

      <div v-else-if="displayedNotifications.length === 0">
        <EmptyState
          :title="t('reminders.emptyTitle', '当前没有待处理提醒')"
          :description="t('reminders.emptyDesc', '新的订单、通知或异常事件会在这里集中展示。')"
        />
      </div>

      <div v-else class="space-y-3">
        <article
          v-for="notification in displayedNotifications"
          :key="notification.id"
          class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4 transition-colors"
          :class="{ 'hover:border-(--border-hover)': Boolean(resolveTargetRoute(notification)) }"
        >
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <StatusBadge :variant="notification.is_read ? 'neutral' : 'warning'">
                  {{ notification.is_read ? t('common.read', '已读') : t('common.unread', '未读') }}
                </StatusBadge>
                <h2 class="truncate text-sm font-semibold text-(--text-main)">
                  {{
                    renderNotificationText(t, notification.title) ||
                    t('reminders.untitled', '未命名提醒')
                  }}
                </h2>
              </div>
              <p class="mt-2 text-sm text-(--text-secondary)">
                {{
                  renderNotificationText(t, notification.content) ||
                  t('reminders.noContent', '暂无补充说明')
                }}
              </p>
              <div class="mt-3 text-xs text-(--text-muted)">
                {{ formatDate(notification.created_at, { hour12: false }) }}
              </div>
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <AppButton
                v-if="resolveTargetRoute(notification)"
                variant="ghost"
                size="md"
                :text="t('common.view', '查看')"
                @click="openTarget(notification)"
              />
              <AppButton
                v-if="!notification.is_read && canWriteNotifications"
                :data-testid="`mark-read-${notification.id}`"
                variant="secondary"
                size="md"
                :loading="markingIds.has(notification.id)"
                :disabled="markingIds.has(notification.id) || markingAll"
                :text="t('reminders.markRead', '标记已读')"
                @click="handleMarkAsRead(notification.id)"
              />
            </div>
          </div>
        </article>
      </div>
    </div>
  </ManagementListShell>
</template>

<script setup>
import { computed, onMounted, onActivated, ref, unref } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useNotifications } from '@/composables/useNotifications';
import { useAccessControl } from '@/composables/useAccessControl';
import { resolveSafeInternalRoute } from '@/adapters/files-ops';
import { renderNotificationText } from '@/utils/notification-text';
import AppButton from '@/components/ui/AppButton.vue';
import SegmentedControl from '@/components/ui/SegmentedControl.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import { formatDate } from '@/utils/formatters';

const { t } = useI18n();
const { hasPermission, loadPermissions } = useAccessControl();
let router = null;
try {
  router = useRouter();
} catch {
  router = null;
}

const {
  notifications,
  unreadCount,
  loading,
  loadError,
  permissionDenied,
  permissionDeniedReason,
  fetchNotifications,
  markAsRead,
  markAllAsRead,
  setAdminMode,
} = useNotifications();

const readFilter = ref('all'); // 'all' | 'unread'
const readFilterOptions = computed(() => [
  { value: 'all', label: t('settings.notifications.filterAll', '全部') },
  { value: 'unread', label: t('common.unread', '未读') },
]);
const canWriteNotifications = computed(() => hasPermission('notifications:write'));
const markingIds = ref(new Set());
const markingAll = ref(false);

const notificationsList = computed(() => unref(notifications) || []);
const displayedNotifications = computed(() =>
  readFilter.value === 'unread'
    ? notificationsList.value.filter((item) => !item.is_read)
    : notificationsList.value
);
const unreadCountValue = computed(() => Number(unref(unreadCount) || 0));
const isLoading = computed(() => Boolean(unref(loading)));
const loadErrorValue = computed(() => String(unref(loadError) || ''));
const isPermissionDenied = computed(() => Boolean(unref(permissionDenied)));
const permissionReason = computed(() => String(unref(permissionDeniedReason) || ''));

const resolveTargetRoute = (notification) =>
  resolveSafeInternalRoute(notification?.link, notification?.order_id);

const openTarget = (notification) => {
  const target = resolveTargetRoute(notification);
  if (!target || !router) return;
  if (!notification.is_read && canWriteNotifications.value) {
    void handleMarkAsRead(notification.id);
  }
  void router.push(target);
};

const handleMarkAsRead = async (id) => {
  if (!canWriteNotifications.value || !id || markingIds.value.has(id)) return;
  const next = new Set(markingIds.value);
  next.add(id);
  markingIds.value = next;
  try {
    await markAsRead(id);
  } finally {
    const cleaned = new Set(markingIds.value);
    cleaned.delete(id);
    markingIds.value = cleaned;
  }
};

const handleMarkAllAsRead = async () => {
  if (!canWriteNotifications.value || markingAll.value || unreadCountValue.value <= 0) return;
  markingAll.value = true;
  try {
    await markAllAsRead();
  } finally {
    markingAll.value = false;
  }
};

let skipFirstActivated = true;

onMounted(() => {
  void loadPermissions();
  setAdminMode({ preserveIfSameMode: true });
  fetchNotifications();
});

onActivated(() => {
  if (skipFirstActivated) {
    skipFirstActivated = false;
    return;
  }
  fetchNotifications();
});
</script>
