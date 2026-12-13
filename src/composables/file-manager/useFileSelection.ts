import { ref, computed, watch, type Ref } from 'vue';

/** 可选择项接口 */
interface SelectableItem {
  id: string;
  [key: string]: unknown;
}

export function useFileSelection(displayedItems: Ref<SelectableItem[]>) {
  const selectedIds = ref<Set<string>>(new Set());

  // 列表变更（搜索过滤/分页切换/删除）时自动裁剪不再可见的过期选中项，防止幽灵计数与误删
  watch(displayedItems, (items) => {
    if (selectedIds.value.size === 0) return;
    const validIds = new Set((items || []).map((item) => item.id));
    let changed = false;
    const next = new Set<string>();
    for (const id of selectedIds.value) {
      if (validIds.has(id)) {
        next.add(id);
      } else {
        changed = true;
      }
    }
    if (changed) {
      selectedIds.value = next;
    }
  });

  const toggleSelect = (item: SelectableItem): void => {
    const next = new Set(selectedIds.value);
    if (next.has(item.id)) {
      next.delete(item.id);
    } else {
      next.add(item.id);
    }
    selectedIds.value = next;
  };

  const isAllSelected = computed(
    () =>
      displayedItems.value.length > 0 &&
      displayedItems.value.every((item) => selectedIds.value.has(item.id))
  );

  const selectAll = (): void => {
    if (isAllSelected.value) {
      selectedIds.value = new Set();
    } else {
      selectedIds.value = new Set(displayedItems.value.map((f) => f.id));
    }
  };

  const clearSelection = (): void => {
    if (selectedIds.value.size === 0) return;
    selectedIds.value = new Set();
  };

  const selectedCount = computed(() => selectedIds.value.size);

  const getSelectedItems = (): SelectableItem[] => {
    return displayedItems.value.filter((item) => selectedIds.value.has(item.id));
  };

  const getSelectedIdsArray = (): string[] => {
    return Array.from(selectedIds.value);
  };

  return {
    selectedIds,
    selectedCount,
    isAllSelected,
    toggleSelect,
    selectAll,
    clearSelection,
    getSelectedItems,
    getSelectedIdsArray,
  };
}
