<template>
  <div data-tree-node>
    <!-- 节点行 -->
    <div
      ref="rowEl"
      class="group flex w-full cursor-pointer items-center gap-1 rounded-lg px-2 py-1.5 text-left text-sm transition-colors"
      :class="
        selectedId === node.id
          ? 'bg-(--color-primary-bg) font-medium text-(--color-primary-text)'
          : 'text-(--text-secondary) hover:bg-(--bg-hover)'
      "
      :style="{ paddingLeft: `${level * 12 + 6}px` }"
      role="treeitem"
      :aria-selected="selectedId === node.id"
      :aria-expanded="hasChildren ? expanded : undefined"
      :tabindex="selectedId === node.id || !selectedId ? 0 : -1"
      @click="$emit('select', node.id)"
      @keydown.enter.prevent="$emit('select', node.id)"
      @keydown.space.prevent="$emit('select', node.id)"
      @keydown="handleTreeKeydown"
    >
      <!-- 展开/折叠按钮 -->
      <AppButton
        v-if="hasChildren"
        variant="ghost"
        size="xs"
        icon-only
        class="size-5 shrink-0"
        :aria-label="expanded ? t('product.categoryTree.collapse') : t('product.categoryTree.expand')"
        :aria-expanded="expanded"
        @click.stop="expanded = !expanded"
      >
        <AppIcon :name="expanded ? 'chevron-down' : 'chevron-right'" class="size-3.5" />
      </AppButton>
      <span v-else class="w-5 shrink-0" />

      <!-- 分类名称 -->
      <span class="min-w-0 flex-1 truncate" :title="node.name">{{ node.name }}</span>

      <!-- 商品数量徽章（桌面悬停/聚焦时让位给操作按钮，避免窄侧栏挤压名称） -->
      <span
        v-if="node.product_count && node.product_count > 0"
        class="shrink-0 rounded-full bg-(--bg-muted) px-1.5 py-0.5 text-xs tabular-nums text-(--text-muted) lg:group-hover:hidden lg:group-focus-within:hidden"
      >
        {{ node.product_count }}
      </span>

      <!-- 操作按钮（桌面 hover/focus 显示，窄屏常显） -->
      <div
        class="flex shrink-0 items-center gap-0.5 lg:hidden lg:group-hover:flex lg:group-focus-within:flex"
      >
        <AppButton
          variant="ghost"
          size="xs"
          icon-only
          class="size-6"
          :title="t('product.categoryTree.add_child')"
          :aria-label="t('product.categoryTree.add_child')"
          @click.stop="$emit('add-child', node)"
        >
          <AppIcon name="plus" class="size-3.5" />
        </AppButton>
        <AppButton
          variant="ghost"
          size="xs"
          icon-only
          class="size-6"
          :title="t('product.categoryTree.edit')"
          :aria-label="t('product.categoryTree.edit')"
          @click.stop="$emit('edit', node)"
        >
          <AppIcon name="pencil" class="size-3.5" />
        </AppButton>
        <AppButton
          variant="ghost"
          size="xs"
          icon-only
          class="size-6 text-(--color-danger-text) hover:bg-(--color-danger-bg)"
          :title="t('product.categoryTree.delete')"
          :aria-label="t('product.categoryTree.delete')"
          @click.stop="$emit('delete', node)"
        >
          <AppIcon name="trash" class="size-3.5" />
        </AppButton>
      </div>
    </div>

    <!-- 子节点（递归渲染） -->
    <div v-if="expanded && hasChildren">
      <CategoryTreeNode
        v-for="child in node.children"
        :key="child.id"
        :node="child"
        :level="level + 1"
        :selected-id="selectedId"
        @select="$emit('select', $event)"
        @edit="$emit('edit', $event)"
        @add-child="$emit('add-child', $event)"
        @delete="$emit('delete', $event)"
      />
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const { t } = useI18n();

const props = defineProps({
  node: { type: Object, required: true },
  level: { type: Number, required: true },
  selectedId: { type: String, default: null },
});

defineEmits(['select', 'edit', 'add-child', 'delete']);

const hasDescendantSelected = (children, targetId) => {
  if (!targetId || !Array.isArray(children)) return false;
  for (const child of children) {
    if (child.id === targetId || hasDescendantSelected(child.children, targetId)) {
      return true;
    }
  }
  return false;
};

// 默认折叠子分类，避免首屏树过长；若当前选中项位于子树内则自动展开路径
const expanded = ref(hasDescendantSelected(props.node.children, props.selectedId));
const rowEl = ref(null);

const hasChildren = computed(() => props.node.children && props.node.children.length > 0);

watch(
  () => props.selectedId,
  (nextId) => {
    if (nextId && hasDescendantSelected(props.node.children, nextId)) {
      expanded.value = true;
    }
  }
);

// ARIA tree 方向键导航：↑↓ 在可见节点间移动，→ 展开/下钻，← 折叠/回父级
const focusTreeItem = (el) => {
  if (!(el instanceof HTMLElement)) return;
  el.tabIndex = 0;
  el.focus();
};

const handleTreeKeydown = (e) => {
  if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(e.key)) return;
  const tree = rowEl.value?.closest('[role="tree"]');
  if (!tree) return;
  const items = [...tree.querySelectorAll('[role="treeitem"]')];
  const idx = items.indexOf(rowEl.value);
  if (idx < 0) return;

  if (e.key === 'ArrowDown' && idx < items.length - 1) {
    e.preventDefault();
    focusTreeItem(items[idx + 1]);
  } else if (e.key === 'ArrowUp' && idx > 0) {
    e.preventDefault();
    focusTreeItem(items[idx - 1]);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    if (hasChildren.value && !expanded.value) {
      expanded.value = true;
    } else if (hasChildren.value && idx < items.length - 1) {
      // 已展开：文档序的下一个 treeitem 即第一个可见子节点
      focusTreeItem(items[idx + 1]);
    }
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    if (hasChildren.value && expanded.value) {
      expanded.value = false;
    } else {
      // 回到父节点行
      const parentRow = rowEl.value
        ?.closest('[data-tree-node]')
        ?.parentElement?.closest('[data-tree-node]')
        ?.querySelector(':scope > [role="treeitem"]');
      focusTreeItem(parentRow);
    }
  }
};
</script>
