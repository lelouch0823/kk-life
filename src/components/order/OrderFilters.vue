<template>
  <AppFilterBar>
    <template #actions>
      <!-- Mobile: Icon buttons only -->
      <div class="flex shrink-0 items-center gap-1 lg:hidden">
        <AppButton
          v-if="showCreate"
          variant="primary"
          size="sm"
          class="!h-9 !w-9 !gap-0 !px-0 shadow-sm [&_span]:hidden"
          :title="t('order.manage.create')"
          @click="$emit('create')"
        >
          <template #icon-left>
            <AppIcon name="plus" class="size-5" />
          </template>
        </AppButton>

        <!-- Mobile Stats Button -->
        <AppButton
          variant="white"
          size="sm"
          class="text-primary !h-9 !w-9 !gap-0 !px-0 [&_span]:hidden"
          :title="t('dashboard.stats')"
          @click="$emit('show-stats')"
        >
          <template #icon-left>
            <AppIcon name="chart-bar" class="size-5" />
          </template>
        </AppButton>

        <AppButton
          variant="white"
          size="sm"
          :disabled="exporting"
          :loading="exporting"
          class="!h-9 !w-9 !gap-0 !px-0 text-(--text-main) [&_span]:hidden"
          :title="t('order.manage.export')"
          @click="$emit('export')"
        >
          <template #icon-left>
            <AppIcon name="document-arrow-down" class="size-4" />
          </template>
        </AppButton>
      </div>
    </template>

    <template #filters>
      <div class="grid w-full grid-cols-2 gap-2 sm:grid-cols-4 lg:flex lg:w-auto lg:flex-wrap lg:items-center">
        <!-- 销售筛选 -->
        <div class="min-w-0 lg:w-32 xl:w-36">
          <Select
            :model-value="filters.salesperson"
            :options="salespersonOptions"
            :placeholder="isMobile ? t('order.manage.salesShort') : t('order.manage.allSalespersons')"
            :aria-label="t('order.manage.allSalespersons')"
            size="sm"
            @update:model-value="$emit('update:filters', { ...filters, salesperson: $event })"
          />
        </div>

        <!-- 状态筛选 -->
        <div class="min-w-0 lg:w-28 xl:w-32">
          <Select
            :model-value="filters.status"
            :options="statusOptions"
            :placeholder="isMobile ? t('order.manage.statusShort') : t('order.manage.allStatuses')"
            :aria-label="t('order.manage.allStatuses')"
            size="sm"
            @update:model-value="$emit('update:filters', { ...filters, status: $event })"
          />
        </div>

        <!-- 采购状态筛选 -->
        <div class="min-w-0 lg:w-34 xl:w-40">
          <Select
            :model-value="filters.procurementStatus"
            :options="procurementStatusOptions"
            :placeholder="
              isMobile
                ? t('order.manage.procurementStatusShort')
                : t('order.manage.allProcurementStatuses')
            "
            :aria-label="t('order.manage.allProcurementStatuses')"
            size="sm"
            @update:model-value="$emit('update:filters', { ...filters, procurementStatus: $event })"
          />
        </div>

        <div class="min-w-0 lg:w-34 xl:w-40">
          <Select
            :model-value="filters.deliveryStatus"
            :options="deliveryStatusOptions"
            :placeholder="
              isMobile ? t('order.manage.deliveryStatusShort') : t('order.manage.allDeliveryStatuses')
            "
            :aria-label="t('order.manage.allDeliveryStatuses')"
            size="sm"
            @update:model-value="$emit('update:filters', { ...filters, deliveryStatus: $event })"
          />
        </div>
      </div>

      <!-- 搜索：本地防抖后再上抛，避免每敲一个字符触发一次 loadOrders -->
      <div class="min-w-0 basis-full lg:min-w-[12rem] lg:flex-1">
        <SearchInput
          :model-value="filters.search"
          :placeholder="t('common.searchPlaceholder')"
          size="sm"
          @update:model-value="onSearchInput"
          @search="$emit('search')"
        />
      </div>

      <!-- Desktop: inline actions next to search -->
      <div class="hidden shrink-0 items-center gap-2 lg:flex">
        <AppButton
          v-if="showCreate"
          variant="primary"
          size="sm"
          class="shadow-primary/20 whitespace-nowrap shadow-sm xl:px-4"
          @click="$emit('create')"
        >
          <template #icon-left>
            <AppIcon name="plus" class="size-4" />
          </template>
          {{ t('order.manage.create') }}
        </AppButton>

        <AppButton
          variant="white"
          size="sm"
          class="text-primary !h-9 !w-9 !gap-0 !px-0 [&_span]:hidden"
          :title="t('dashboard.stats')"
          @click="$emit('show-stats')"
        >
          <template #icon-left>
            <AppIcon name="chart-bar" class="size-5" />
          </template>
        </AppButton>

        <AppButton
          variant="white"
          size="sm"
          :disabled="exporting"
          :loading="exporting"
          class="!h-9 !w-9 !gap-0 !px-0 text-(--text-main) [&_span]:hidden"
          :title="t('order.manage.export')"
          @click="$emit('export')"
        >
          <template #icon-left>
            <AppIcon name="arrow-down-tray" class="size-4" />
          </template>
        </AppButton>
      </div>
    </template>
  </AppFilterBar>
</template>

<script setup>
import { computed, onUnmounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useMobileDetect } from '@/composables/useMobileDetect';
import SearchInput from '@/components/ui/SearchInput.vue';
import Select from '@/components/ui/Select.vue';
import AppFilterBar from '@/components/ui/AppFilterBar.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import {
  formatOrderDeliveryStatusLabel,
  formatOrderProcurementStatusLabel,
  formatOrderStatusLabel,
} from '@/utils/display-labels';

const {
  filters,
  salespersons = [],
  statuses = [],
  procurementStatuses = [],
  deliveryStatuses = [],
  exporting = false,
  showCreate = false,
} = defineProps({
  filters: {
    type: Object,
    required: true,
    // { salesperson: '', status: '', search: '' }
  },
  salespersons: {
    type: Array,
    default: () => [],
  },
  statuses: {
    type: Array,
    default: () => [],
  },
  procurementStatuses: {
    type: Array,
    default: () => [],
  },
  deliveryStatuses: {
    type: Array,
    default: () => [],
  },
  exporting: {
    type: Boolean,
    default: false,
  },
  showCreate: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits(['update:filters', 'search', 'export', 'create', 'show-stats']);

// 搜索输入防抖：keydown 触发的 update:modelValue 每 300ms 合并一次上抛，
// 减少逐键 loadOrders 请求（requestId 守卫已保证正确性，这里是减量）
let searchDebounceTimer = null;
const onSearchInput = (value) => {
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => {
    emit('update:filters', { ...filters, search: value });
  }, 300);
};

onUnmounted(() => {
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
});

const { t } = useI18n();

// 移动端检测 (sm breakpoint = 640px)
const { isMobile } = useMobileDetect(640);

const salespersonOptions = computed(() => [
  {
    label: isMobile.value ? t('order.manage.salesShort') : t('order.manage.allSalespersons'),
    value: '',
  },
  ...salespersons.map((s) => ({ label: s.name, value: s.id })),
]);

const statusOptions = computed(() => [
  {
    label: isMobile.value ? t('order.manage.statusShort') : t('order.manage.allStatuses'),
    value: '',
  },
  ...statuses.map((s) => ({ label: formatOrderStatusLabel(t, s), value: s })),
]);

const procurementStatusOptions = computed(() => [
  {
    label: isMobile.value
      ? t('order.manage.procurementStatusShort')
      : t('order.manage.allProcurementStatuses'),
    value: '',
  },
  ...procurementStatuses.map((s) => ({ label: formatOrderProcurementStatusLabel(t, s), value: s })),
]);

const deliveryStatusOptions = computed(() => [
  {
    label: isMobile.value
      ? t('order.manage.deliveryStatusShort')
      : t('order.manage.allDeliveryStatuses'),
    value: '',
  },
  ...deliveryStatuses.map((s) => ({ label: formatOrderDeliveryStatusLabel(t, s), value: s })),
]);
</script>

<style scoped>
/* 隐藏横向滚动条 */
.scrollbar-none {
  -ms-overflow-style: none;
  scrollbar-width: none;
}
.scrollbar-none::-webkit-scrollbar {
  display: none;
}
</style>
