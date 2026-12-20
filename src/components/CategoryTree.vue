<template>
  <div class="category-tree">
    <!-- 头部：标题 + 添加/收起按钮 -->
    <div class="mb-2.5 flex items-center justify-between gap-1 px-1">
      <h3 class="truncate text-sm font-semibold text-(--text-main)">
        {{ t('product.categoryTree.title') }}
      </h3>
      <div class="flex shrink-0 items-center gap-0.5">
        <AppButton
          variant="ghost"
          size="sm"
          class="!h-7 !w-7 !p-0"
          :title="t('product.categoryTree.add')"
          :aria-label="t('product.categoryTree.add')"
          @click="$emit('add')"
        >
          <AppIcon name="plus" class="size-4" />
        </AppButton>
        <AppButton
          v-if="collapsible"
          variant="ghost"
          size="sm"
          class="!h-7 !w-7 !p-0 hidden text-(--text-muted) lg:inline-flex"
          :title="t('product.categoryTree.collapsePanel')"
          :aria-label="t('product.categoryTree.collapsePanel')"
          data-testid="category-sidebar-collapse"
          @click="$emit('collapse')"
        >
          <AppIcon name="chevron-double-left" class="size-4" />
        </AppButton>
      </div>
    </div>

    <!-- 全部商品选项 -->
    <AppButton
      variant="ghost"
      block
      size="sm"
      class="mb-1 !justify-between !px-2 !py-1.5"
      :class="
        selectedId === null ? 'bg-(--color-primary-bg) font-medium text-(--color-primary-text)' : ''
      "
      @click="$emit('select', null)"
    >
      <span class="flex min-w-0 items-center gap-2">
        <AppIcon name="squares-2x2" class="size-4 shrink-0" />
        <span class="truncate">{{ t('product.categoryTree.all') }}</span>
      </span>
      <span
        v-if="totalProductCount > 0"
        class="shrink-0 rounded-full bg-(--bg-muted) px-1.5 py-0.5 text-xs tabular-nums text-(--text-muted)"
      >
        {{ totalProductCount }}
      </span>
    </AppButton>

    <!-- 树节点列表（role=tree 使 treeitem 的 ARIA 层级有效） -->
    <div v-if="nodes.length > 0" role="tree" class="space-y-0.5">
      <CategoryTreeNode
        v-for="node in nodes"
        :key="node.id"
        :node="node"
        :level="0"
        :selected-id="selectedId"
        @select="$emit('select', $event)"
        @edit="$emit('edit', $event)"
        @add-child="$emit('add-child', $event)"
        @delete="$emit('delete', $event)"
      />
    </div>

    <!-- 空状态 -->
    <div v-else class="py-6 text-center text-sm text-(--text-muted)">
      {{ t('product.categoryTree.empty') }}
    </div>
  </div>
</template>

<script setup>
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import CategoryTreeNode from './CategoryTreeNode.vue';

const { t } = useI18n();

defineProps({
  nodes: { type: Array, required: true },
  selectedId: { type: String, default: null },
  totalProductCount: { type: Number, default: 0 },
  collapsible: { type: Boolean, default: false },
});

defineEmits(['select', 'edit', 'add-child', 'delete', 'add', 'collapse']);
</script>
