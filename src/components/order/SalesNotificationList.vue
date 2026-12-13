<template>
  <div
    class="flex max-h-[min(75dvh,32rem)] w-full flex-col overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card) shadow-xl"
  >
    <!-- Header -->
    <div
      class="flex items-center justify-between gap-2 border-b border-(--border-color) bg-(--bg-muted) px-4 py-2"
    >
      <h3 class="sales-editorial-serif text-base font-medium text-(--text-main)">
        {{ t('notification.title') }}
      </h3>
      <div class="flex items-center gap-1">
        <AppButton
          v-if="unreadCount > 0"
          variant="link"
          size="sm"
          class="!min-h-11 px-2 text-xs text-primary"
          @click="markAllAsRead"
        >
          {{ t('notification.markAllRead') }}
        </AppButton>
        <AppButton
          variant="ghost"
          size="sm"
          :aria-label="t('sales.common.closeNotifications', '关闭通知')"
          class="sales-spring-press -mr-1.5 !size-11 !rounded-full !p-0 text-(--text-muted) hover:text-(--text-main)"
          @click="close()"
        >
          <template #icon-left>
            <AppIcon name="x-mark" class="size-5" />
          </template>
        </AppButton>
      </div>
    </div>

    <!-- List -->
    <div class="min-h-[100px] flex-1 overflow-y-auto overscroll-contain">
      <div
        v-if="showErrorState"
        class="flex flex-col items-center justify-center gap-3 p-6 text-center"
        data-testid="notification-error"
      >
        <p class="text-sm text-(--text-main)">{{ t('common.loadFailed') }}</p>
        <AppButton variant="primary" size="sm" class="min-h-11" data-testid="notification-retry" @click="runFetch">
          {{ t('common.retry') }}
        </AppButton>
      </div>

      <div
        v-else-if="loading && notifications.length === 0"
        class="flex flex-col items-center justify-center p-12 text-center text-(--text-muted)"
      >
        <AppIcon name="spinner" class="text-primary mx-auto mb-3 size-6 animate-spin" />
        <span class="text-xs font-medium">{{ t('common.loading') }}</span>
      </div>

      <div v-else-if="notifications.length === 0" class="py-4">
        <EmptyState icon="inbox" :title="t('notification.empty')" size="sm" />
      </div>

      <div v-else class="divide-y divide-(--border-color)">
        <TransitionGroup
          name="sales-list"
          tag="ul"
          class="m-0 list-none divide-y divide-(--border-color) p-0"
        >
          <li
            v-for="item in notifications"
            :key="item.id"
            class="group flex items-stretch transition-colors duration-150 hover:bg-(--bg-hover)"
            :class="{ 'bg-(--color-primary-bg)': item.is_read === 0 }"
            data-testid="notification-item"
          >
            <!-- 主点击区域（与右侧标记已读按钮平级，消除 role="button" 嵌套按钮违规） -->
            <AppButton
              variant="ghost"
              size="sm"
              class="flex !h-auto min-h-11 min-w-0 flex-1 shrink !items-start !justify-start !gap-3 !rounded-none !bg-transparent !p-4 text-left !whitespace-normal focus-visible:bg-(--bg-hover) focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring,var(--color-primary)) focus-visible:ring-inset active:!scale-[0.99] [&>span]:flex [&>span]:w-full [&>span]:min-w-0 [&>span]:items-start [&>span]:justify-start [&>span]:gap-3"
              data-testid="notification-open"
              @click="handleClick(item)"
            >
              <!-- Icon based on type -->
              <span class="mt-1.5 shrink-0" aria-hidden="true">
                <span
                  v-if="item.type === 'order'"
                  class="bg-info block size-2 rounded-full shadow-sm"
                ></span>
                <span
                  v-else-if="item.type === 'deadline'"
                  class="bg-warning block size-2 rounded-full shadow-sm"
                ></span>
                <span v-else class="block size-2 rounded-full bg-(--text-muted) shadow-sm"></span>
              </span>

              <span class="block min-w-0 flex-1">
                <span
                  class="group-hover:text-primary block truncate pr-2 text-sm font-medium text-(--text-main) transition-colors"
                  :class="{ 'font-semibold': item.is_read === 0 }"
                  :title="renderText(item.title)"
                >
                  {{ renderText(item.title) }}
                </span>
                <span
                  class="text-secondary mt-0.5 line-clamp-2 block text-xs leading-relaxed font-normal"
                  :title="renderText(item.content)"
                >
                  {{ renderText(item.content) }}
                </span>
                <span
                  class="sales-editorial-mono text-muted mt-2 flex items-center gap-1.5 text-xs font-medium tracking-wider uppercase"
                >
                  <AppIcon name="clock" class="size-3 shrink-0" aria-hidden="true" />
                  {{ formatDate(item.created_at) }}
                </span>
              </span>
            </AppButton>

            <!-- 独立未读标记与触控友好的“标记已读”操作按钮（>=44px，与主按钮严格平级） -->
            <div v-if="item.is_read === 0" class="flex shrink-0 items-center gap-1 pr-3 pl-1">
              <AppButton
                variant="ghost"
                size="sm"
                icon-only
                shape="circle"
                class="sales-spring-press text-primary !size-11 hover:bg-(--bg-hover)"
                :aria-label="t('notification.markAsRead', '标记为已读')"
                :title="t('notification.markAsRead', '标记为已读')"
                data-testid="notification-mark-read"
                @click="markAsRead(item.id)"
              >
                <template #icon-left>
                  <AppIcon name="check" class="size-4" aria-hidden="true" />
                </template>
              </AppButton>
              <span
                aria-hidden="true"
                class="size-2 shrink-0 rounded-full motion-safe:animate-pulse"
                style="background-color: var(--sales-gold-deep)"
              />
            </div>
          </li>
        </TransitionGroup>
      </div>
    </div>
  </div>
</template>

<script setup>
import { onMounted, ref, computed } from 'vue';
import { useNotifications } from '@/composables/useNotifications';
import { useI18n } from '@/composables/useI18n';
import { formatDate } from '@/utils/formatters';
import { renderNotificationText } from '@/utils/notification-text';
import AppButton from '@/components/ui/AppButton.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  close: { type: Function, default: () => {} },
  onNavigate: { type: Function, default: null },
});

const {
  notifications,
  unreadCount,
  loading,
  initialized,
  markAsRead,
  markAllAsRead,
  fetchNotifications,
} = useNotifications();
const { t } = useI18n();
const attemptedFetch = ref(false);

const showErrorState = computed(
  () =>
    attemptedFetch.value && !loading.value && !initialized.value && notifications.value.length === 0
);

const runFetch = async () => {
  attemptedFetch.value = true;
  await fetchNotifications();
};

onMounted(() => {
  runFetch();
});

const renderText = (val) => renderNotificationText(t, val);

const handleClick = async (item) => {
  if (item.is_read === 0) {
    await markAsRead(item.id);
  }

  // 销售端通过 onNavigate 回调处理跳转
  if (props.onNavigate && item.orderId) {
    props.onNavigate(item.orderId);
    if (props.close) props.close();
  } else if (props.close) {
    props.close();
  }
};
</script>
