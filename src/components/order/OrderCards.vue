<template>
  <div class="space-y-3">
    <!-- 加载状态 -->
    <template v-if="loading">
      <Skeleton template="list-card" :count="5" />
    </template>

    <!-- 订单卡片 -->
    <template v-else-if="data.length > 0">
      <!-- 移动端轻量批量勾选栏（与桌面 OrderTable 多选对等，无缝联动 FloatingSelectionBar） -->
      <div
        v-if="selectable"
        data-testid="order-cards-selection-bar"
        class="flex items-center justify-between gap-2 rounded-xl border border-(--border-color) bg-(--bg-muted)/50 px-3 py-2 text-xs"
      >
        <div class="flex items-center gap-2">
          <AppCheckbox
            :checked="isAllSelected"
            :indeterminate="isPartialSelected"
            :aria-label="t('common.selectAll', '全选')"
            data-testid="order-cards-select-all"
            @change="toggleSelectAll"
          />
          <span class="font-medium text-(--text-main)">{{ t('common.selectAll', '全选') }}</span>
        </div>

        <div class="flex items-center gap-2">
          <span
            v-if="selectedIds.length > 0"
            data-testid="order-cards-selected-count"
            class="font-medium text-(--color-primary-text)"
          >
            {{ t('order.manage.selectedCount', { count: selectedIds.length }) }}
          </span>
          <AppButton
            v-if="selectedIds.length > 0"
            variant="link"
            size="xs"
            data-testid="order-cards-clear-selection"
            @click="clearSelection"
          >
            {{ t('order.manage.cancelSelect', '取消选择') }}
          </AppButton>
          <span v-else class="font-mono text-(--text-muted)">
            {{ data.length }}
          </span>
        </div>
      </div>

      <AppCard
        v-for="order in data"
        :key="order.id"
        clickable
        :selected="selectable && isSelected(order.id)"
        class="group"
        @click="$emit('detail', order)"
      >
        <div class="flex items-start gap-3">
          <!-- 移动端轻量多选框 -->
          <div v-if="selectable" class="pt-1" @click.stop>
            <AppCheckbox
              :checked="isSelected(order.id)"
              :aria-label="t('common.selectRow', '选择该行')"
              :data-testid="`order-card-select-${order.id}`"
              @change="toggleSelect(order.id)"
            />
          </div>

          <!-- 主图 -->
          <div
            class="size-16 shrink-0 overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-muted)"
          >
            <AppImage
              v-if="order.mainImage"
              :src="order.mainImage"
              :alt="order.name || order.orderNo"
              :blurhash="order.mainImageBlurhash"
              fit="cover"
              class="order-card-image size-full"
              rounded="none"
            />
            <div v-else class="flex size-full items-center justify-center">
              <AppIcon name="photo" class="size-6 stroke-[1.5] text-(--text-secondary)/30" />
            </div>
          </div>

          <!-- 信息 -->
          <div class="min-w-0 flex-1">
            <div class="flex items-start justify-between gap-2">
              <div
                class="flex min-w-0 flex-1 items-center gap-2 truncate pr-2 font-bold text-(--text-main)"
              >
                <span class="block truncate" :title="order.productName || '-'">{{
                  order.productName || '-'
                }}</span>
                <span
                  v-if="order.hasNewFeedback"
                  class="bg-danger size-2.5 shrink-0 animate-pulse rounded-full border-2 border-(--bg-card)"
                ></span>
              </div>
              <div class="shrink-0" @click.stop>
                <slot name="status" :order="order"></slot>
              </div>
            </div>
            <div
              class="mt-1.5 truncate text-xs font-medium text-(--text-secondary)"
              :title="`${order.salespersonName || order.salesperson?.name || ''} ${order.store || order.salesperson?.store ? '· ' + (order.store || order.salesperson?.store) : ''}`"
            >
              {{ order.salespersonName || order.salesperson?.name }}
              <template v-if="order.store || order.salesperson?.store">
                · {{ order.store || order.salesperson?.store }}
              </template>
            </div>
            <div
              class="mt-1 truncate font-mono text-xs text-(--text-secondary)/60 select-all"
              :title="order.orderNo"
            >
              {{ order.orderNo }}
            </div>
          </div>
        </div>

        <!-- 底部操作栏 -->
        <template #footer>
          <div class="flex items-center justify-between" @click.stop>
            <span class="text-xs text-(--text-secondary)/60">{{
              formatDate(order.createdAt, { hour: undefined, minute: undefined })
            }}</span>
            <AppButton
              v-if="canManage"
              variant="secondary"
              size="sm"
              class="bg-(--color-primary-bg) text-(--color-primary-text) hover:bg-primary/15"
              @click="$emit('edit', order)"
            >
              {{ t('order.manage.editOrder') }}
            </AppButton>
          </div>
        </template>
      </AppCard>
    </template>

    <!-- 空状态 -->
    <EmptyState v-else icon="file" :title="t('order.portal.emptyOrders')" />
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { formatDate } from '@/utils/formatters';
import EmptyState from '@/components/ui/EmptyState.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import AppCard from '@/components/ui/AppCard.vue';

const props = defineProps({
  data: {
    type: Array,
    required: true,
  },
  loading: {
    type: Boolean,
    default: false,
  },
  canManage: {
    type: Boolean,
    default: true,
  },
  selectable: {
    type: Boolean,
    default: false,
  },
  selectedIds: {
    type: Array,
    default: () => [],
  },
});

const emit = defineEmits(['detail', 'edit', 'update:selectedIds']);

const { t } = useI18n();

const selectedOnPageCount = computed(
  () => props.selectedIds.filter((id) => props.data.some((order) => order.id === id)).length
);

const isAllSelected = computed(
  () => props.data.length > 0 && selectedOnPageCount.value === props.data.length
);

const isPartialSelected = computed(
  () => selectedOnPageCount.value > 0 && selectedOnPageCount.value < props.data.length
);

const isSelected = (id) => props.selectedIds.includes(id);

const toggleSelect = (id) => {
  const next = [...props.selectedIds];
  const idx = next.indexOf(id);
  if (idx === -1) {
    next.push(id);
  } else {
    next.splice(idx, 1);
  }
  emit('update:selectedIds', next);
};

const toggleSelectAll = (checked) => {
  const visibleIds = props.data.map((order) => order.id);
  if (checked) {
    const merged = new Set(props.selectedIds);
    for (const id of visibleIds) merged.add(id);
    emit('update:selectedIds', [...merged]);
  } else {
    const visibleSet = new Set(visibleIds);
    emit(
      'update:selectedIds',
      props.selectedIds.filter((id) => !visibleSet.has(id))
    );
  }
};

const clearSelection = () => {
  emit('update:selectedIds', []);
};
</script>
