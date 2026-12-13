<template>
  <SurfaceSection class="flex h-full flex-col" body-class="flex flex-1 flex-col justify-between gap-4">
    <template #header>
      <div class="flex items-center gap-2">
        <AppIcon name="building-storefront" class="size-4 shrink-0 text-primary" />
        <h3 class="text-sm font-semibold text-(--text-main)">
          {{ t('dashboard.scopedStoresTitle', '所辖门店经营对比') }}
        </h3>
      </div>
    </template>

    <template #actions>
      <span class="text-xs text-(--text-muted)">
        {{ t('dashboard.scopedStoresSubtitle', '仅展示授权门店') }}
      </span>
    </template>

    <div v-if="stores.length > 0" class="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div
        v-for="store in stores"
        :key="store.storeId"
        class="space-y-2.5 rounded-xl border border-(--border-color) bg-(--bg-secondary) p-3.5"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="truncate text-xs font-semibold text-(--text-main)">
            {{ store.storeName }}
          </span>
          <StatusBadge :variant="store.pendingCount > 0 ? 'warning' : 'success'">
            {{
              store.pendingCount > 0
                ? t('dashboard.pendingCountBadge', '{count} 待审', { count: store.pendingCount })
                : t('dashboard.allCleared', '已清零')
            }}
          </StatusBadge>
        </div>

        <div class="flex items-baseline justify-between gap-2 tabular-nums">
          <span class="font-mono text-xl font-bold text-(--text-main)">{{ store.weekCount }}</span>
          <span class="text-xs text-(--text-muted)">
            {{ t('dashboard.todayShort', '今日') }} {{ store.todayCount }} ·
            {{ t('dashboard.weekShort', '本周') }}
          </span>
        </div>

        <div>
          <div class="mb-1 flex items-center justify-between text-xs text-(--text-muted)">
            <span>{{ t('dashboard.fulfillmentRate', '履约完成率') }}</span>
            <span class="font-mono font-semibold text-(--text-main) tabular-nums">
              {{ store.fulfillmentRate }}%
            </span>
          </div>
          <div class="h-1.5 overflow-hidden rounded-full bg-(--bg-muted)">
            <div
              class="h-full rounded-full bg-success transition-all duration-300"
              :style="{ width: `${store.fulfillmentRate}%` }"
            />
          </div>
        </div>
      </div>
    </div>

    <div
      v-else
      class="flex flex-1 items-center justify-center rounded-xl border border-dashed border-(--border-color) p-6 text-xs text-(--text-muted)"
    >
      {{ t('dashboard.noStoreBreakdown', '当前门店暂无订单记录') }}
    </div>

    <div
      class="flex items-center justify-between gap-2 border-t border-(--border-subtle) pt-3 text-xs text-(--text-muted)"
    >
      <span class="tabular-nums">
        {{ t('dashboard.scopedStoresTotal', '授权门店活跃预订单共 {count} 笔', { count: totalActiveOrders }) }}
      </span>
      <AppButton
        v-if="canManageOrders"
        variant="ghost"
        size="sm"
        :text="t('dashboard.manageStoreOrders', '管理本店预订单')"
        @click="$emit('navigate', { name: 'Orders' })"
      >
        <template #icon-right>
          <AppIcon name="arrow-right" class="size-3.5" />
        </template>
      </AppButton>
    </div>
  </SurfaceSection>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import SurfaceSection from '@/design-system/composed/SurfaceSection.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  stores: { type: Array, default: () => [] },
  canManageOrders: { type: Boolean, default: true },
});

defineEmits(['navigate']);

const { t } = useI18n();

const totalActiveOrders = computed(() =>
  props.stores.reduce((sum, item) => sum + Number(item.activeCount || 0), 0)
);
</script>
