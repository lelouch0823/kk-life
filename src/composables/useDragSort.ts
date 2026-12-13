import { ref, onScopeDispose, type Ref } from 'vue';

interface DragSortOptions<T> {
  onReorder?: (newItems: T[], fromIndex: number, toIndex: number) => void;
}

const TOUCH_HOLD_MS = 500;
const TOUCH_CANCEL_MOVE_PX = 8;

/**
 * 拖拽排序 Composable
 * 支持桌面端 HTML5 Drag & Drop 与移动端长按触摸排序（防滑动误触与定时器泄漏）
 */
export function useDragSort<T>(items: Ref<T[]>, options: DragSortOptions<T> = {}) {
  const { onReorder } = options;

  const dragIndex: Ref<number | null> = ref(null);
  const dragOverIndex: Ref<number | null> = ref(null);

  let touchStartTimer: ReturnType<typeof setTimeout> | null = null;
  let touchDragIndex: number | null = null;
  let touchStartX = 0;
  let touchStartY = 0;

  const clearTouchTimer = (): void => {
    if (touchStartTimer) {
      clearTimeout(touchStartTimer);
      touchStartTimer = null;
    }
  };

  const resetTouchState = (): void => {
    clearTouchTimer();
    touchDragIndex = null;
    dragIndex.value = null;
    dragOverIndex.value = null;
  };

  onScopeDispose(() => {
    clearTouchTimer();
  });

  // ========== 桌面端拖拽 ==========

  const handleDragStart = (index: number, e: DragEvent): void => {
    dragIndex.value = index;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(index));
    }
  };

  const handleDragEnd = (): void => {
    dragIndex.value = null;
    dragOverIndex.value = null;
  };

  const handleDragOver = (index: number): void => {
    if (dragIndex.value !== null && dragIndex.value !== index) {
      dragOverIndex.value = index;
    }
  };

  const handleDragLeave = (): void => {
    dragOverIndex.value = null;
  };

  const handleDrop = (targetIndex: number): void => {
    const fromIndex = dragIndex.value;
    if (
      fromIndex === null ||
      fromIndex === targetIndex ||
      fromIndex < 0 ||
      fromIndex >= items.value.length ||
      targetIndex < 0 ||
      targetIndex >= items.value.length
    ) {
      dragIndex.value = null;
      dragOverIndex.value = null;
      return;
    }

    const newItems = [...items.value];
    const [removed] = newItems.splice(fromIndex, 1);
    newItems.splice(targetIndex, 0, removed);

    dragIndex.value = null;
    dragOverIndex.value = null;

    if (onReorder) {
      onReorder(newItems, fromIndex, targetIndex);
    }
  };

  // ========== 移动端触摸拖拽 ==========

  const handleTouchStart = (index: number, e: TouchEvent): void => {
    clearTouchTimer();
    const touch = e.touches?.[0];
    touchStartX = touch?.clientX ?? 0;
    touchStartY = touch?.clientY ?? 0;

    touchStartTimer = setTimeout(() => {
      touchStartTimer = null;
      touchDragIndex = index;
      dragIndex.value = index;
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(50);
      }
    }, TOUCH_HOLD_MS);
  };

  const handleTouchMove = (e: TouchEvent): void => {
    const touch = e.touches?.[0];
    if (!touch) return;

    // 尚未进入拖拽态时若手指产生明显位移，判定为用户在滚动页面并取消长按定时器
    if (touchDragIndex === null) {
      if (
        touchStartTimer &&
        (Math.abs(touch.clientX - touchStartX) > TOUCH_CANCEL_MOVE_PX ||
          Math.abs(touch.clientY - touchStartY) > TOUCH_CANCEL_MOVE_PX)
      ) {
        clearTouchTimer();
      }
      return;
    }

    if (e.cancelable) {
      e.preventDefault();
    }

    const element = document.elementFromPoint(touch.clientX, touch.clientY);
    if (element) {
      const sortableItem = element.closest('[data-sortable-index]');
      if (sortableItem) {
        const index = parseInt((sortableItem as HTMLElement).dataset.sortableIndex || '', 10);
        if (!Number.isNaN(index) && index !== touchDragIndex) {
          dragOverIndex.value = index;
        }
      }
    }
  };

  const handleTouchEnd = (): void => {
    clearTouchTimer();
    if (touchDragIndex !== null && dragOverIndex.value !== null) {
      handleDrop(dragOverIndex.value);
    }
    resetTouchState();
  };

  const handleTouchCancel = (): void => {
    resetTouchState();
  };

  const getDragClass = (index: number): string => {
    if (dragIndex.value === index) {
      return 'opacity-50 scale-95';
    }
    if (dragOverIndex.value === index) {
      return 'ring-2 ring-primary ring-offset-2';
    }
    return '';
  };

  return {
    dragIndex,
    dragOverIndex,
    getDragClass,
    handleDragStart,
    handleDragEnd,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
    handleTouchCancel,
  };
}
