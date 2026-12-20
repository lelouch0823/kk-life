<template>
  <FloatingSelectionBar :visible="selectedCount > 0">
    <template #summary>
      <span class="text-sm font-medium text-(--color-primary-text)">
        {{ t('order.manage.selectedCount', { count: selectedCount }) }}
      </span>
      <AppButton variant="link" size="sm" @click="$emit('cancel')">
        {{ t('order.manage.cancelSelect') }}
      </AppButton>
    </template>

    <!-- 批量确认 -->
    <AppButton
      :disabled="processing"
      class="shadow-primary/10 shadow-lg"
      @click="$emit('action', 'confirm')"
    >
      <template #icon-left>
        <AppIcon name="check" class="size-4.5" />
      </template>
      {{ t('order.manage.batchConfirm') }}
    </AppButton>

    <!-- 批量驳回 -->
    <AppButton
      :disabled="processing"
      variant="outline"
      class="border-warning/30 bg-warning/10 text-warning shadow-warning/10 hover:border-warning/40 hover:bg-warning/15 hover:text-warning shadow-lg"
      @click="$emit('action', 'reject')"
    >
      <template #icon-left>
        <AppIcon name="x-mark" class="size-4.5" />
      </template>
      {{ t('order.manage.batchReject') }}
    </AppButton>

    <!-- 批量作废 -->
    <AppButton
      variant="danger"
      :disabled="processing"
      class="shadow-danger/10 shadow-lg"
      @click="$emit('action', 'void')"
    >
      <template #icon-left>
        <AppIcon name="trash" class="size-4" />
      </template>
      {{ t('order.manage.batchVoid') }}
    </AppButton>

    <!-- 分隔线 -->
    <div class="h-6 w-px bg-(--border-color)" />

    <!-- 批量变更状态下拉（统一迁移至 DropdownMenu 原语） -->
    <DropdownMenu
      ref="statusDropdownRef"
      placement="top-start"
      :disabled="processing"
      :aria-label="t('order.manage.batchChangeStatus')"
      menu-class="w-48"
    >
      <template #trigger="{ open, triggerAttrs }">
        <AppButton
          variant="outline"
          :disabled="processing"
          class="shadow-lg"
          v-bind="triggerAttrs"
        >
          <template #icon-left>
            <AppIcon name="arrows-up-down" class="size-4" />
          </template>
          {{ t('order.manage.batchChangeStatus') }}
          <template #icon-right>
            <AppIcon
              name="chevron-down"
              class="size-3 transition-transform duration-150 motion-reduce:transition-none"
              :class="{ 'rotate-180': open }"
            />
          </template>
        </AppButton>
      </template>

      <template #default="{ close }">
        <AppButton
          v-for="statusOption in statusOptions"
          :key="statusOption.value"
          role="menuitem"
          variant="ghost"
          size="sm"
          class="flex min-h-9 w-full !justify-start gap-2 rounded-lg px-3 py-2 text-left text-sm hover:bg-(--bg-hover)"
          :class="{ 'text-(--text-muted)': statusOption.disabled }"
          :disabled="statusOption.disabled"
          @click="handleStatusSelect(statusOption.value, close)"
        >
          <span class="size-2 shrink-0 rounded-full" :class="statusOption.colorClass" />
          <span>{{ statusOption.label }}</span>
        </AppButton>
      </template>
    </DropdownMenu>

    <!-- 批量导出 -->
    <AppButton
      variant="ghost"
      :disabled="processing || exporting"
      class="shadow-lg"
      @click="$emit('action', 'export')"
    >
      <template #icon-left>
        <AppIcon
          :name="exporting ? 'spinner' : 'document-arrow-down'"
          :class="['size-4', { 'animate-spin': exporting }]"
        />
      </template>
      {{ t('order.manage.batchExport') }}
    </AppButton>

    <!-- 批量打印 -->
    <AppButton
      variant="ghost"
      :disabled="processing"
      class="shadow-lg"
      @click="$emit('action', 'print')"
    >
      <template #icon-left>
        <AppIcon name="printer" class="size-4" />
      </template>
      {{ t('order.manage.batchPrint') }}
    </AppButton>
  </FloatingSelectionBar>
</template>

<script setup>
import { ref, computed, onDeactivated } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import DropdownMenu from '@/components/ui/DropdownMenu.vue';
import FloatingSelectionBar from '@/design-system/composed/FloatingSelectionBar.vue';
import { getStatusDotClass } from '@/design-system/toneContract';
import { formatOrderStatusLabel } from '@/utils/display-labels';
import { normalizeOrderStatus } from '@/utils/order-state-machine';

const props = defineProps({
  selectedCount: {
    type: Number,
    default: 0,
  },
  processing: {
    type: Boolean,
    default: false,
  },
  exporting: {
    type: Boolean,
    default: false,
  },
  statuses: {
    type: Array,
    default: () => [],
  },
});

const emit = defineEmits(['action', 'cancel', 'changeStatus']);

const { t } = useI18n();

const statusDropdownRef = ref(null);

// 状态选项（带颜色标识）—— 颜色统一走 tone-contract，
// 与 StatusBadge/StatusSelector/订单列表的状态点保持同一语义映射。
// API（ORDER_FILTER_STATUSES）返回纯字符串数组，组件内默认列表为
// {value,label} 对象：这里统一归一化，避免对字符串展开对象导致
// value/label 均为 undefined（曾导致批量改状态菜单全空白）。
const statusOptions = computed(() => {
  // 如果有从 API 返回的状态列表，使用它；否则使用默认列表
  const statusList =
    props.statuses.length > 0
      ? props.statuses
      : [
          { value: 'pending', label: t('order.statuses.pending') },
          { value: 'confirmed', label: t('order.statuses.confirmed') },
          { value: 'rejected', label: t('order.statuses.rejected') },
          { value: 'production', label: t('order.statuses.production') },
          { value: 'shipping', label: t('order.statuses.shipping') },
          { value: 'arrived', label: t('order.statuses.arrived') },
          { value: 'fulfilled', label: t('order.statuses.fulfilled') },
          { value: 'void', label: t('order.statuses.void') },
        ];

  const seen = new Set();
  const normalizedOptions = [];
  for (const s of statusList) {
    const rawValue = typeof s === 'string' ? s : s?.value;
    const value = normalizeOrderStatus(rawValue) || rawValue;
    if (!value || value === 'delivered' || seen.has(value)) continue;
    seen.add(value);
    const label = typeof s === 'string' ? formatOrderStatusLabel(t, value) : s?.label || formatOrderStatusLabel(t, value);
    normalizedOptions.push({
      value,
      label,
      colorClass: getStatusDotClass(value),
      disabled: false,
    });
  }
  return normalizedOptions;
});

const handleStatusSelect = (status, closeMenu) => {
  closeMenu?.();
  emit('changeStatus', status);
};

onDeactivated(() => {
  statusDropdownRef.value?.close?.(false);
});
</script>
