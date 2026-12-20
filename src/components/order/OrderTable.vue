<template>
  <AppTable
    :columns="columns"
    :data="data"
    :loading="loading"
    :aria-label="t('order.manage.title', '订单列表')"
    table-min-width="960px"
    row-key="id"
    class="h-full"
    no-border
    clickable
    :virtual="data.length > 50"
    :estimate-size="64"
    :sticky-first-column="true"
    @row-click="$emit('detail', $event)"
  >
    <template #toolbar>
      <slot name="toolbar" />
    </template>
    <template #footer>
      <slot name="footer" />
    </template>
    <!-- Custom Header for Selection -->
    <template #header-selection>
      <div class="flex items-center justify-center">
        <AppCheckbox
          :checked="isAllSelected"
          :indeterminate="isPartialSelected"
          :aria-label="t('common.selectAll', '全选')"
          @change="toggleSelectAll"
        />
      </div>
    </template>

    <!-- Selection Cell -->
    <template #cell-selection="{ row }">
      <div class="flex items-center justify-center" @click.stop>
        <AppCheckbox
          :checked="isSelected(row.id)"
          :aria-label="t('common.selectRow', '选择该行')"
          @change="toggleSelect(row.id)"
        />
      </div>
    </template>

    <!-- Product Info Cell -->
    <template #cell-product="{ row }">
      <div class="flex items-center gap-3">
        <!-- Thumbnail -->
        <div
          class="size-10 shrink-0 overflow-hidden rounded border border-(--border-color) bg-(--bg-muted)"
        >
          <AppImage
            v-if="row.mainImage"
            :src="row.mainImage"
            :alt="row.productName || t('order.productImage', '商品图片')"
            :blurhash="row.mainImageBlurhash"
            fit="cover"
            class="size-full"
            rounded="none"
          />
          <div v-else class="flex size-full items-center justify-center">
            <AppIcon name="photo" class="size-4 stroke-[1.5] text-(--text-secondary)/30" />
          </div>
        </div>

        <!-- Name & Dot -->
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2 font-bold text-(--text-main)">
            <span class="block truncate" :title="row.productName || '-'">{{
              row.productName || '-'
            }}</span>
            <span
              v-if="row.hasNewFeedback"
              class="bg-danger size-2.5 shrink-0 animate-pulse rounded-full border-2 border-(--bg-card)"
              :title="t('order.portal.hasUpdate')"
            ></span>
          </div>
        </div>
      </div>
    </template>

    <!-- Quantity Cell -->
    <template #cell-quantity="{ value }">
      <span class="font-mono font-medium text-(--text-main)">{{ value || 1 }}</span>
    </template>

    <!-- Salesperson Cell -->
    <template #cell-salesperson="{ row }">
      <AppTableTextStack
        v-if="row.salespersonName"
        :primary="row.salespersonName"
        :secondary="row.store"
      />
      <span v-else class="text-(--text-muted)">-</span>
    </template>

    <!-- Order No Cell -->
    <template #cell-orderNo="{ value }">
      <span class="block truncate font-mono text-xs text-(--text-secondary)" :title="value">{{
        value
      }}</span>
    </template>

    <!-- Status Cell -->
    <template #cell-status="{ row }">
      <!-- 阻止状态切换按钮的点击冒泡到行，避免同时打开详情弹窗（与移动端 OrderCards 一致） -->
      <div class="inline-flex min-w-0" @click.stop>
        <slot name="status" :order="row">
          <!-- Fallback if no slot provided -->
          <AppTableStatusPill :label="row.status" variant="default" size="xs" />
        </slot>
      </div>
    </template>

    <!-- Created At Cell -->
    <template #cell-createdAt="{ value }">
      <span class="text-xs text-(--text-secondary)">{{ formatTime(value) }}</span>
    </template>

    <!-- Actions Cell -->
    <template #cell-actions="{ row }">
      <div
        class="flex items-center justify-center gap-1.5 opacity-70 transition-opacity group-hover:opacity-100 focus-within:opacity-100 max-lg:opacity-100"
      >
        <AppButton
          variant="ghost"
          size="xs"
          icon-only
          class="text-(--text-secondary) hover:bg-(--color-info-bg) hover:text-(--color-info-text)"
          :aria-label="t('common.view')"
          :title="t('common.view')"
          @click.stop="$emit('detail', row)"
        >
          <template #icon-left>
            <AppIcon name="eye" class="size-4" />
          </template>
        </AppButton>
        <AppButton
          v-if="canManage"
          variant="ghost"
          size="xs"
          icon-only
          class="text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--color-primary-text)"
          :aria-label="t('common.edit')"
          :title="t('common.edit')"
          @click.stop="$emit('edit', row)"
        >
          <template #icon-left>
            <AppIcon name="pencil-alt" class="size-4" />
          </template>
        </AppButton>
        <AppButton
          v-if="canManage && row.status !== 'void'"
          variant="ghost"
          size="xs"
          icon-only
          class="text-(--text-secondary) hover:bg-danger/10 hover:text-danger"
          :aria-label="t('order.actions.void')"
          :title="t('order.actions.void')"
          @click.stop="$emit('void', row)"
        >
          <template #icon-left>
            <AppIcon name="no-symbol" class="size-4" />
          </template>
        </AppButton>
      </div>
    </template>
  </AppTable>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import AppTable from '@/components/ui/AppTable.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppTableTextStack from '@/components/ui/AppTableTextStack.vue';
import AppTableStatusPill from '@/components/ui/AppTableStatusPill.vue';
import { formatTime } from '@/utils/formatters';

const props = defineProps({
  data: {
    type: Array,
    required: true,
  },
  loading: {
    type: Boolean,
    default: false,
  },
  selectable: {
    type: Boolean,
    default: false,
  },
  selectedIds: {
    type: Array,
    default: () => [],
  },
  canManage: {
    type: Boolean,
    default: true,
  },
});

const emit = defineEmits(['update:selectedIds', 'detail', 'edit', 'void']);

const { t } = useI18n();

const columns = computed(() => {
  const cols = [
    { key: 'product', label: t('order.form.productName'), align: 'left', minWidth: '180px' },
    {
      key: 'quantity',
      label: t('order.form.quantity'),
      kind: 'numeric',
      align: 'center',
      width: '1%',
      minWidth: '80px',
    },
    { key: 'salesperson', label: t('salesperson.name'), align: 'center', minWidth: '110px' },
    { key: 'orderNo', label: t('order.orderNo'), align: 'center', minWidth: '130px' },
    {
      key: 'status',
      label: t('order.status'),
      kind: 'status',
      align: 'left',
      width: '1%',
      minWidth: '7.5rem',
      maxWidth: '9rem',
    },
    {
      key: 'createdAt',
      label: t('order.createdAt'),
      kind: 'datetime',
      align: 'center',
      width: '1%',
      minWidth: '116px',
    },
    { key: 'actions', label: t('common.actions'), align: 'center', width: '1%', minWidth: '108px', nowrap: true },
  ];

  if (props.selectable) {
    cols.unshift({ key: 'selection', label: '', align: 'center', width: '48px', class: 'px-0' });
  }

  return cols;
});

// 用 id 集合比较而非 length：selectedIds 是跨页共享状态，
// 仅比较长度会在"第 1 页选满后翻到第 2 页"时误判为已全选，
// 此时点全选会静默清掉第 1 页的选择
const selectedOnPageCount = computed(
  () => props.selectedIds.filter((id) => props.data.some((order) => order.id === id)).length
);

const isAllSelected = computed(() => {
  return props.data.length > 0 && selectedOnPageCount.value === props.data.length;
});

const isPartialSelected = computed(() => {
  return selectedOnPageCount.value > 0 && selectedOnPageCount.value < props.data.length;
});

// selectedIds 是跨页共享状态：全选/取消全选都必须以"当前页 ids"为操作集
// 与既有选择做并集/差集，不能整表替换——否则翻页后点全选会静默丢弃
// 其他页已勾选的订单
const toggleSelectAll = (checked) => {
  const pageIds = props.data.map((order) => order.id);
  if (checked) {
    const merged = new Set(props.selectedIds);
    for (const id of pageIds) merged.add(id);
    emit('update:selectedIds', [...merged]);
  } else {
    const pageIdSet = new Set(pageIds);
    emit(
      'update:selectedIds',
      props.selectedIds.filter((id) => !pageIdSet.has(id))
    );
  }
};

const isSelected = (id) => props.selectedIds.includes(id);

const toggleSelect = (id) => {
  const newSelected = [...props.selectedIds];
  const index = newSelected.indexOf(id);
  if (index === -1) {
    newSelected.push(id);
  } else {
    newSelected.splice(index, 1);
  }
  emit('update:selectedIds', newSelected);
};
</script>
