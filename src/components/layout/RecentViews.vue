<template>
  <div v-if="recentViews.length > 0" class="mb-4">
    <!-- 标题栏：与侧边栏分组标题对齐；右侧为清空与折叠操作 -->
    <div class="mb-2 flex items-center justify-between gap-2 px-3">
      <span class="text-xs font-medium tracking-wider text-(--text-muted) uppercase">
        {{ t('sidebar.recentViews') }}
      </span>
      <div class="flex items-center gap-0.5">
        <AppButton
          v-if="!isCollapsed"
          variant="ghost"
          size="xs"
          class="h-auto px-1.5 py-0.5 text-[11px] font-medium text-(--text-muted) hover:bg-(--color-danger-bg) hover:text-(--color-danger-text)"
          @click="handleClear"
        >
          {{ t('sidebar.clearRecent') }}
        </AppButton>
        <AppButton
          variant="ghost"
          size="xs"
          icon-only
          class="size-6 text-(--text-muted)"
          :aria-label="
            isCollapsed
              ? t('sidebar.expandRecent', '展开最近访问')
              : t('sidebar.collapseRecent', '收起最近访问')
          "
          :aria-expanded="(!isCollapsed).toString()"
          @click="isCollapsed = !isCollapsed"
        >
          <template #icon-left>
            <AppIcon
              name="chevron-right"
              class="size-3 transition-transform duration-200 motion-reduce:transition-none"
              :class="isCollapsed ? '' : 'rotate-90'"
            />
          </template>
        </AppButton>
      </div>
    </div>

    <!-- 访问列表 -->
    <transition name="fade">
      <ul v-if="!isCollapsed" class="space-y-1">
        <li v-for="item in displayItems" :key="`${item.type}-${item.id}`">
          <AppButton
            variant="ghost"
            block
            class="h-auto w-full justify-start gap-2.5 rounded-lg border-l-2 border-transparent px-3 py-2 text-left text-sm font-medium whitespace-normal text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--text-main)"
            :title="item.title"
            @click="navigateTo(item)"
          >
            <span class="flex w-full min-w-0 items-center gap-2.5">
              <AppIcon
                :name="getRecentViewIcon(item.type)"
                class="size-5 shrink-0 text-(--text-muted)"
                aria-hidden="true"
              />
              <span class="min-w-0 flex-1">
                <span class="block truncate text-sm font-medium">{{ item.title }}</span>
                <span class="block text-[11px] font-normal text-(--text-muted)">
                  {{ formatRelativeTime(item.timestamp) }}
                </span>
              </span>
            </span>
          </AppButton>
        </li>
      </ul>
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
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useRecentViews } from '@/composables/useRecentViews';
import { getAdminFeatureByEntityType, getAdminFeaturePath } from '@/config/admin-features';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';

const emit = defineEmits(['navigate']);

const router = useRouter();
const { t } = useI18n();
const { recentViews, clearRecentViews } = useRecentViews();

const isCollapsed = ref(false);
const nowMs = ref(Date.now());
let relativeTimeTimer = null;

onMounted(() => {
  relativeTimeTimer = setInterval(() => {
    nowMs.value = Date.now();
  }, 60_000);
});

onUnmounted(() => {
  if (relativeTimeTimer) {
    clearInterval(relativeTimeTimer);
    relativeTimeTimer = null;
  }
});

// 最多显示 5 条
const displayItems = computed(() => recentViews.value.slice(0, 5));

const getRecentViewIcon = (type) => {
  return getAdminFeatureByEntityType(type)?.icon || 'document';
};

/**
 * 导航到详情页，同时通知父侧边栏在移动端收起抽屉
 */
const navigateTo = (item) => {
  const feature = getAdminFeatureByEntityType(item.type);
  if (!feature) return;
  router.push({ path: getAdminFeaturePath(feature.key), query: { id: item.id } });
  emit('navigate');
};

/**
 * 格式化相对时间（基于响应式 nowMs 自动随时间推进）
 */
const formatRelativeTime = (timestamp) => {
  const diff = Math.max(0, nowMs.value - timestamp);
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

@media (prefers-reduced-motion: reduce) {
  .fade-enter-active,
  .fade-leave-active {
    transition: none;
  }
}
</style>
