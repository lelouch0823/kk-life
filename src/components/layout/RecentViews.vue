<template>
  <div v-if="recentViews.length > 0" class="mb-4">
    <!-- 标题栏：折叠切换 + 清空按钮 -->
    <div class="mb-2 flex items-center justify-between px-3">
      <AppButton
        variant="ghost"
        size="sm"
        class="tracking-wider uppercase"
        @click="isCollapsed = !isCollapsed"
      >
        <template #icon-left>
          <AppIcon
            name="chevron-right"
            class="size-3 transition-transform duration-200"
            :class="isCollapsed ? '' : 'rotate-90'"
          />
        </template>
        {{ t('sidebar.recentViews') }}
      </AppButton>
      <AppButton
        v-if="!isCollapsed"
        variant="ghost"
        size="sm"
        class="text-(--color-danger)"
        @click="handleClear"
      >
        {{ t('sidebar.clearRecent') }}
      </AppButton>
    </div>

    <!-- 访问列表 -->
    <transition name="fade">
      <div v-if="!isCollapsed" class="space-y-0.5">
        <div
          v-for="item in displayItems"
          :key="`${item.type}-${item.id}`"
          role="button"
          tabindex="0"
          class="group flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm transition-all duration-150 hover:bg-(--bg-hover) focus-visible:bg-(--bg-hover) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
          :title="item.title"
          @click="navigateTo(item)"
          @keydown.enter.prevent="navigateTo(item)"
          @keydown.space.prevent="navigateTo(item)"
        >
          <AppIcon :name="getRecentViewIcon(item.type)" class="size-4 shrink-0 text-(--text-muted)" />
          <span
            class="min-w-0 flex-1 truncate text-(--text-secondary) group-hover:text-(--text-main)"
          >
            {{ item.title }}
          </span>
          <span class="text-muted shrink-0 text-xs">
            {{ formatRelativeTime(item.timestamp) }}
          </span>
        </div>
      </div>
    </transition>

    <!-- 清空确认：误触不可恢复，必须二次确认 -->
    <ConfirmDialog
      v-model="showClearConfirm"
      type="warning"
      :title="t('sidebar.clearRecent')"
      :message="t('sidebar.clearRecentConfirm')"
      :confirm-text="t('common.confirm')"
      :cancel-text="t('common.cancel')"
      @confirm="clearRecentViews"
    />
  </div>
</template>

<script setup>
import { ref, computed } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useRecentViews } from '@/composables/useRecentViews';
import { getAdminFeatureByEntityType, getAdminFeaturePath } from '@/config/admin-features';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';

const router = useRouter();
const { t } = useI18n();
const { recentViews, clearRecentViews } = useRecentViews();

// 折叠状态（默认展开）
const isCollapsed = ref(false);

// 最多显示 5 条
const displayItems = computed(() => recentViews.value.slice(0, 5));

const getRecentViewIcon = (type) => {
  return getAdminFeatureByEntityType(type)?.icon || 'document';
};

/**
 * 导航到详情页
 * 通过 query 参数传递 id，由目标页面的 watch 处理打开详情弹窗
 */
const navigateTo = (item) => {
  const feature = getAdminFeatureByEntityType(item.type);
  if (!feature) return;
  router.push({ path: getAdminFeaturePath(feature.key), query: { id: item.id } });
};

/**
 * 格式化相对时间
 */
const formatRelativeTime = (timestamp) => {
  const now = Date.now();
  const diff = now - timestamp;
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (seconds < 60) return t('common.justNow');
  if (minutes < 60) return t('common.minutesAgo', { count: minutes });
  if (hours < 24) return t('common.hoursAgo', { count: hours });
  return t('common.daysAgo', { count: days });
};

const showClearConfirm = ref(false);

/**
 * 清空所有记录（带确认）
 */
const handleClear = () => {
  showClearConfirm.value = true;
};
</script>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 150ms var(--ease-in-out);
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
