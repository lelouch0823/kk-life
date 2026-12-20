<template>
  <Teleport to="body">
    <!-- 外部点击透明遮罩（层级紧贴菜单之下、高于底层 Modal） -->
    <div
      v-if="modelValue"
      aria-hidden="true"
      class="fixed inset-0 bg-transparent"
      :style="{ zIndex: overlayZIndex }"
      @click="close"
      @contextmenu.prevent="close"
    />

    <transition name="fade" @after-enter="onAfterEnter">
      <div
        v-if="modelValue"
        ref="menuRef"
        class="shadow-glass fixed max-w-[260px] min-w-[168px] overflow-y-auto rounded-lg border border-(--border-color) bg-(--bg-card)/95 p-1 ring-1 ring-(--border-color)/40 backdrop-blur-md focus:outline-none"
        :style="floatingStyle"
        role="menu"
        tabindex="-1"
        @contextmenu.prevent
        @keydown="handleKeydown"
      >
        <template v-for="(item, index) in items" :key="item.id || item.label || index">
          <!-- Separator -->
          <div
            v-if="item.type === 'separator'"
            class="my-1 border-t border-(--border-color)"
            role="separator"
          />

          <!-- Menu Item -->
          <button
            v-else
            :ref="(el) => setItemRef(el, index)"
            type="button"
            class="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-(--bg-hover) focus-visible:bg-(--bg-hover) focus-visible:outline-none"
            :class="{
              'text-(--color-danger-text) hover:bg-(--color-danger-bg) focus-visible:bg-(--color-danger-bg)':
                item.danger,
              'text-(--text-main)': !item.danger,
              'cursor-not-allowed opacity-50': item.disabled,
            }"
            role="menuitem"
            :tabindex="focusedIndex === index ? 0 : -1"
            :disabled="item.disabled"
            @click="handleClick(item)"
            @mouseenter="!item.disabled && (focusedIndex = index)"
          >
            <AppIcon v-if="typeof item.icon === 'string'" :name="item.icon" class="size-4 shrink-0" />
            <component :is="item.icon" v-else-if="item.icon" class="size-4 shrink-0" />
            <span class="truncate">{{ item.label }}</span>
          </button>
        </template>
      </div>
    </transition>
  </Teleport>
</template>

<script setup>
import { computed, ref, nextTick, watch, onUnmounted } from 'vue';
import { useModalStack } from '@/composables/useModalStack';
import { useAnchoredFloating } from '@/composables/useAnchoredFloating';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  modelValue: {
    type: Boolean,
    required: true,
  },
  x: {
    type: Number,
    default: 0,
  },
  y: {
    type: Number,
    default: 0,
  },
  items: {
    type: Array,
    default: () => [],
  },
});

const emit = defineEmits(['update:modelValue', 'select']);

const { generateModalId, register, unregister, registerLayer, getZIndex } = useModalStack();
const contextMenuId = ref(generateModalId());
let layerHandle = null;

const menuZIndex = computed(() => getZIndex(contextMenuId.value, 'popover'));
const overlayZIndex = computed(() => Math.max(1, menuZIndex.value - 1));

const menuRef = ref(null);
const itemRefs = new Map();
const focusedIndex = ref(-1);
let previouslyFocusedElement = null;

const close = () => {
  emit('update:modelValue', false);
};

const isOpenRef = computed(() => props.modelValue);
const anchorPoint = computed(() => ({ x: props.x, y: props.y }));

const { floatingStyle, update: updateFloatingPosition } = useAnchoredFloating({
  floatingRef: menuRef,
  virtualPoint: anchorPoint,
  isOpen: isOpenRef,
  placement: 'bottom-start',
  offset: 2,
  viewportPadding: 8,
  estimatedWidth: 200,
  estimatedHeight: 220,
  zIndex: menuZIndex,
  onViewportResize: () => close(),
});

const actionableIndices = computed(() =>
  props.items
    .map((item, index) => (item.type !== 'separator' && !item.disabled ? index : -1))
    .filter((i) => i !== -1)
);

const setItemRef = (el, index) => {
  if (el) {
    itemRefs.set(index, el);
  } else {
    itemRefs.delete(index);
  }
};

const focusItem = (index) => {
  focusedIndex.value = index;
  nextTick(() => {
    itemRefs.get(index)?.focus?.();
  });
};

const focusFirstActionable = () => {
  if (actionableIndices.value.length > 0) {
    focusItem(actionableIndices.value[0]);
  } else {
    menuRef.value?.focus?.();
  }
};

const onAfterEnter = () => {
  updateFloatingPosition();
  focusFirstActionable();
};

const unregisterMenuLayer = () => {
  if (layerHandle) {
    layerHandle.unregister();
    layerHandle = null;
  } else {
    unregister(contextMenuId.value);
  }
};

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      previouslyFocusedElement = typeof document !== 'undefined' ? document.activeElement : null;
      if (typeof registerLayer === 'function') {
        layerHandle = registerLayer({
          id: contextMenuId.value,
          band: 'popover',
          lockScroll: false,
          onEscape: close,
        });
      } else {
        register(contextMenuId.value);
      }
      nextTick(() => {
        updateFloatingPosition();
        focusFirstActionable();
      });
    } else {
      unregisterMenuLayer();
      focusedIndex.value = -1;
      itemRefs.clear();
      if (
        previouslyFocusedElement?.isConnected &&
        typeof previouslyFocusedElement.focus === 'function'
      ) {
        try {
          previouslyFocusedElement.focus({ preventScroll: true });
        } catch {
          previouslyFocusedElement.focus();
        }
      }
      previouslyFocusedElement = null;
    }
  },
  { immediate: true }
);

onUnmounted(() => {
  unregisterMenuLayer();
});

const handleKeydown = (e) => {
  const indices = actionableIndices.value;

  switch (e.key) {
    case 'ArrowDown': {
      if (indices.length === 0) return;
      e.preventDefault();
      const currentPos = indices.indexOf(focusedIndex.value);
      const nextPos = currentPos < indices.length - 1 ? currentPos + 1 : 0;
      focusItem(indices[nextPos]);
      break;
    }
    case 'ArrowUp': {
      if (indices.length === 0) return;
      e.preventDefault();
      const currentPos = indices.indexOf(focusedIndex.value);
      const prevPos = currentPos > 0 ? currentPos - 1 : indices.length - 1;
      focusItem(indices[prevPos]);
      break;
    }
    case 'Home': {
      if (indices.length === 0) return;
      e.preventDefault();
      focusItem(indices[0]);
      break;
    }
    case 'End': {
      if (indices.length === 0) return;
      e.preventDefault();
      focusItem(indices[indices.length - 1]);
      break;
    }
    case 'Enter':
    case ' ': {
      e.preventDefault();
      const item = props.items[focusedIndex.value];
      if (item && !item.disabled) {
        handleClick(item);
      }
      break;
    }
    case 'Tab': {
      close();
      break;
    }
    case 'Escape': {
      e.preventDefault();
      e.stopPropagation();
      close();
      break;
    }
  }
};

const handleClick = (item) => {
  if (item.disabled) return;
  if (item.action) {
    item.action();
  }
  emit('select', item);
  close();
};
</script>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.1s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .fade-enter-active,
  .fade-leave-active {
    transition: none;
  }
}
</style>
