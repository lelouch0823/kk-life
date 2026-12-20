import { computed, ref, watch, type Ref } from 'vue';

export interface UseComboboxNavigationOptions<T> {
  /** 下拉选项列表 */
  items: Ref<T[]> | (() => T[]);
  /** 下拉菜单当前是否可见 */
  isOpen: Ref<boolean>;
  /** 构造第 index 项的 DOM id（用于 aria-activedescendant 与 scrollIntoView） */
  getOptionId: (index: number) => string;
  /** 判断选项是否禁用 */
  isItemDisabled?: (item: T, index: number) => boolean;
  /** 回车选中回调 */
  onSelect: (item: T, index: number) => void;
  /** 打开下拉回调（按下方向键但当前关闭时触发） */
  onOpen?: () => void;
  /** 关闭下拉回调（Esc / Tab 时触发） */
  onClose: () => void;
  /** 是否在下拉打开但未高亮任何项时，按 Enter 不拦截默认提交（默认 true） */
  allowEnterWhenUnselected?: boolean;
}

/**
 * 共享 WAI-ARIA 1.2 Combobox + Listbox 键盘导航状态机
 * 统一处理 ArrowDown / ArrowUp / Home / End / Enter（含 Safari IME 保护）/ Escape（阻断冒泡防误关弹窗）/ Tab
 */
export function useComboboxNavigation<T>(options: UseComboboxNavigationOptions<T>) {
  const {
    items,
    isOpen,
    getOptionId,
    isItemDisabled = () => false,
    onSelect,
    onOpen,
    onClose,
    allowEnterWhenUnselected = true,
  } = options;

  const highlightedIndex = ref(-1);
  const isComposing = ref(false);
  let lastCompositionEndAt: number | null = null;

  const getItemList = (): T[] => {
    const list = typeof items === 'function' ? items() : items.value;
    return Array.isArray(list) ? list : [];
  };

  const scrollToHighlighted = (): void => {
    if (highlightedIndex.value < 0 || typeof document === 'undefined') return;
    const optionEl = document.getElementById(getOptionId(highlightedIndex.value));
    if (optionEl && typeof optionEl.scrollIntoView === 'function') {
      optionEl.scrollIntoView({ block: 'nearest' });
    }
  };

  const findFirstEnabledIndex = (): number => {
    const list = getItemList();
    for (let i = 0; i < list.length; i += 1) {
      if (!isItemDisabled(list[i], i)) return i;
    }
    return -1;
  };

  const findLastEnabledIndex = (): number => {
    const list = getItemList();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (!isItemDisabled(list[i], i)) return i;
    }
    return -1;
  };

  const findNextEnabledIndex = (startIndex: number, delta: 1 | -1): number => {
    const list = getItemList();
    const count = list.length;
    if (count === 0) return -1;
    for (let step = 0; step < count; step += 1) {
      const candidate = (startIndex + delta * (step + 1) + count * (step + 2)) % count;
      if (!isItemDisabled(list[candidate], candidate)) {
        return candidate;
      }
    }
    return -1;
  };

  const resetHighlight = (): void => {
    highlightedIndex.value = -1;
  };

  const moveNext = (): void => {
    const next =
      highlightedIndex.value < 0
        ? findFirstEnabledIndex()
        : findNextEnabledIndex(highlightedIndex.value, 1);
    if (next >= 0) {
      highlightedIndex.value = next;
      scrollToHighlighted();
    }
  };

  const movePrev = (): void => {
    const prev =
      highlightedIndex.value < 0
        ? findLastEnabledIndex()
        : findNextEnabledIndex(highlightedIndex.value, -1);
    if (prev >= 0) {
      highlightedIndex.value = prev;
      scrollToHighlighted();
    }
  };

  const moveFirst = (): void => {
    const first = findFirstEnabledIndex();
    if (first >= 0) {
      highlightedIndex.value = first;
      scrollToHighlighted();
    }
  };

  const moveLast = (): void => {
    const last = findLastEnabledIndex();
    if (last >= 0) {
      highlightedIndex.value = last;
      scrollToHighlighted();
    }
  };

  const handleCompositionStart = (): void => {
    isComposing.value = true;
  };

  const handleCompositionEnd = (event: CompositionEvent): void => {
    isComposing.value = false;
    lastCompositionEndAt = event?.timeStamp ?? null;
  };

  const handleKeydown = (event: KeyboardEvent): void => {
    const list = getItemList();

    if (!isOpen.value) {
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && typeof onOpen === 'function') {
        event.preventDefault();
        onOpen();
        if (event.key === 'ArrowDown') moveFirst();
        else moveLast();
      }
      return;
    }

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        if (list.length > 0) moveNext();
        break;
      case 'ArrowUp':
        event.preventDefault();
        if (list.length > 0) movePrev();
        break;
      case 'Home':
        if (list.length > 0) {
          event.preventDefault();
          moveFirst();
        }
        break;
      case 'End':
        if (list.length > 0) {
          event.preventDefault();
          moveLast();
        }
        break;
      case 'Enter': {
        const withinSafariImeWindow =
          lastCompositionEndAt !== null &&
          typeof event.timeStamp === 'number' &&
          Math.abs(event.timeStamp - lastCompositionEndAt) < 50;
        if (isComposing.value || event.isComposing || event.keyCode === 229 || withinSafariImeWindow) {
          return;
        }
        if (highlightedIndex.value >= 0 && highlightedIndex.value < list.length) {
          const item = list[highlightedIndex.value];
          if (!isItemDisabled(item, highlightedIndex.value)) {
            event.preventDefault();
            onSelect(item, highlightedIndex.value);
          }
        } else if (!allowEnterWhenUnselected && list.length > 0) {
          const first = findFirstEnabledIndex();
          if (first >= 0) {
            event.preventDefault();
            onSelect(list[first], first);
          }
        }
        break;
      }
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        resetHighlight();
        onClose();
        break;
      case 'Tab':
        resetHighlight();
        onClose();
        break;
    }
  };

  const activeDescendantId = computed(() =>
    isOpen.value && highlightedIndex.value >= 0 ? getOptionId(highlightedIndex.value) : undefined
  );

  watch(isOpen, (open) => {
    if (!open) {
      resetHighlight();
    }
  });

  watch(
    () => getItemList().length,
    (len) => {
      if (highlightedIndex.value >= len) {
        highlightedIndex.value = len > 0 ? len - 1 : -1;
      }
    }
  );

  return {
    highlightedIndex,
    activeDescendantId,
    isComposing,
    moveNext,
    movePrev,
    moveFirst,
    moveLast,
    resetHighlight,
    scrollToHighlighted,
    handleCompositionStart,
    handleCompositionEnd,
    handleKeydown,
  };
}
