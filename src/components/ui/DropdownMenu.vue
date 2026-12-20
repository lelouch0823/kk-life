<template>
  <div ref="containerRef" class="relative inline-flex" v-bind="rootAttrs">
    <!-- Trigger Slot -->
    <div
      ref="triggerWrapperRef"
      class="inline-flex"
      @click="handleTriggerClick"
      @keydown="handleTriggerKeydown"
    >
      <slot
        name="trigger"
        :open="isOpen"
        :toggle="toggle"
        :menu-id="menuId"
        :trigger-attrs="triggerAriaAttrs"
      >
        <AppButton
          variant="secondary"
          :size="size"
          :disabled="disabled"
          v-bind="triggerAriaAttrs"
        >
          <span>{{ label }}</span>
          <template #icon-right>
            <AppIcon
              name="chevron-down"
              class="size-3.5 transition-transform duration-150 motion-reduce:transition-none"
              :class="{ 'rotate-180': isOpen }"
            />
          </template>
        </AppButton>
      </slot>
    </div>

    <!-- Teleported Menu Panel -->
    <Teleport to="body">
      <Transition
        enter-active-class="transition-[transform,opacity] duration-150 ease-out-expo motion-reduce:transition-none"
        enter-from-class="opacity-0 scale-[0.97] -translate-y-1 motion-reduce:translate-y-0 motion-reduce:scale-100"
        enter-to-class="opacity-100 scale-100 translate-y-0"
        leave-active-class="transition-[transform,opacity] duration-100 motion-reduce:transition-none"
        leave-from-class="opacity-100 scale-100"
        leave-to-class="opacity-0 scale-[0.98] motion-reduce:scale-100"
      >
        <div
          v-if="isOpen"
          :id="menuId"
          ref="menuRef"
          role="menu"
          :aria-label="ariaLabel || label || undefined"
          class="fixed min-w-[11rem] overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-card) p-1 text-(--text-main) shadow-xl focus:outline-none"
          :class="menuClass"
          :style="menuStyle"
          @keydown="handleMenuKeydown"
        >
          <slot :close="() => close(true)">
            <template v-for="(item, idx) in items" :key="item.key ?? item.value ?? idx">
              <div
                v-if="item.divider"
                role="separator"
                class="my-1 h-px bg-(--border-subtle)"
              />
              <button
                v-else
                :ref="(el) => setItemRef(el, idx)"
                type="button"
                role="menuitem"
                :disabled="Boolean(item.disabled)"
                :aria-disabled="item.disabled ? 'true' : undefined"
                class="flex min-h-10 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors focus-visible:bg-(--bg-hover) focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45"
                :class="
                  item.danger
                    ? 'text-(--color-danger-text) hover:bg-(--color-danger-bg)/60'
                    : 'text-(--text-main) hover:bg-(--bg-hover)'
                "
                @click="handleSelectItem(item)"
              >
                <AppIcon v-if="item.icon" :name="item.icon" class="size-4 shrink-0" />
                <span class="min-w-0 flex-1 truncate">{{ item.label }}</span>
                <span
                  v-if="item.shortcut"
                  class="shrink-0 font-mono text-xs text-(--text-muted)"
                >
                  {{ item.shortcut }}
                </span>
              </button>
            </template>
          </slot>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup>
import { computed, nextTick, onUnmounted, ref, useAttrs, useId, watch } from 'vue';
import { useAnchoredFloating } from '@/composables/useAnchoredFloating';
import { useModalStack } from '@/composables/useModalStack';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

defineOptions({
  inheritAttrs: false,
});

const attrs = useAttrs();
const rootAttrs = computed(() => attrs);

const props = defineProps({
  /** 菜单项数组（可选；亦支持默认插槽自定义 role="menuitem" 子项） */
  items: {
    type: Array,
    default: () => [],
  },
  label: {
    type: String,
    default: '',
  },
  ariaLabel: {
    type: String,
    default: '',
  },
  placement: {
    type: String,
    default: 'bottom-start',
  },
  size: {
    type: String,
    default: 'sm',
  },
  disabled: {
    type: Boolean,
    default: false,
  },
  menuClass: {
    type: String,
    default: '',
  },
  fixedWidth: {
    type: Number,
    default: undefined,
  },
});

const emit = defineEmits(['select', 'open', 'close']);

const menuId = `dropdown-menu-${useId()}`;
const isOpen = ref(false);
const containerRef = ref(null);
const triggerWrapperRef = ref(null);
const menuRef = ref(null);
const itemRefs = new Map();

const { generateModalId, registerLayer } = useModalStack();
const layerId = generateModalId();
let layerHandle = null;
const dynamicZIndex = ref(200);

const { floatingStyle, update } = useAnchoredFloating({
  referenceRef: containerRef,
  floatingRef: menuRef,
  isOpen,
  placement: computed(() => props.placement),
  offset: 6,
  fixedWidth: props.fixedWidth,
  estimatedHeight: 200,
  zIndex: dynamicZIndex,
});

const menuStyle = computed(() => ({
  ...floatingStyle.value,
  zIndex: dynamicZIndex.value,
}));

const triggerAriaAttrs = computed(() => ({
  'aria-haspopup': 'menu',
  'aria-expanded': isOpen.value ? 'true' : 'false',
  'aria-controls': isOpen.value ? menuId : undefined,
}));

const setItemRef = (el, idx) => {
  if (el) itemRefs.set(idx, el);
  else itemRefs.delete(idx);
};

const getInteractiveMenuItems = () => {
  if (!menuRef.value) return [];
  return Array.from(
    menuRef.value.querySelectorAll(
      '[role="menuitem"]:not([disabled]):not([aria-disabled="true"]), [role="menuitemradio"]:not([disabled]):not([aria-disabled="true"]), [role="menuitemcheckbox"]:not([disabled]):not([aria-disabled="true"])'
    )
  );
};

const focusTrigger = () => {
  const focusable = triggerWrapperRef.value?.querySelector('button, [tabindex]:not([tabindex="-1"])');
  if (focusable && typeof focusable.focus === 'function') {
    focusable.focus();
  }
};

const releaseLayer = () => {
  if (layerHandle) {
    layerHandle.unregister();
    layerHandle = null;
  }
};

const open = (focusFirst = false) => {
  if (props.disabled || isOpen.value) return;
  isOpen.value = true;
  releaseLayer();
  layerHandle = registerLayer({
    id: layerId,
    band: 'popover',
    lockScroll: false,
    onEscape: () => close(true),
  });
  dynamicZIndex.value = layerHandle.zIndex.value;
  emit('open');
  update();
  if (focusFirst) {
    nextTick(() => {
      const menuItems = getInteractiveMenuItems();
      menuItems[0]?.focus?.();
    });
  }
};

const close = (restoreFocus = false) => {
  if (!isOpen.value) return;
  isOpen.value = false;
  releaseLayer();
  emit('close');
  if (restoreFocus) {
    nextTick(focusTrigger);
  }
};

const toggle = () => {
  if (isOpen.value) close(false);
  else open(false);
};

const handleTriggerClick = (event) => {
  if (props.disabled) return;
  // 若外部自定义 trigger 插槽已自行调用 toggle 并阻止默认行为则避免重复切换
  if (event.defaultPrevented) return;
  toggle();
};

const handleTriggerKeydown = (event) => {
  if (props.disabled) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    open(true);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (!isOpen.value) {
      open(false);
      nextTick(() => {
        const menuItems = getInteractiveMenuItems();
        menuItems[menuItems.length - 1]?.focus?.();
      });
    }
  } else if (event.key === 'Escape' && isOpen.value) {
    event.preventDefault();
    event.stopPropagation();
    close(true);
  }
};

const handleMenuKeydown = (event) => {
  const menuItems = getInteractiveMenuItems();
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    close(true);
    return;
  }
  if (event.key === 'Tab') {
    close(false);
    return;
  }
  if (menuItems.length === 0) return;

  const currentIdx = menuItems.indexOf(document.activeElement);
  let nextIdx = null;
  if (event.key === 'ArrowDown') {
    nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % menuItems.length;
  } else if (event.key === 'ArrowUp') {
    nextIdx = currentIdx < 0 ? menuItems.length - 1 : (currentIdx - 1 + menuItems.length) % menuItems.length;
  } else if (event.key === 'Home') {
    nextIdx = 0;
  } else if (event.key === 'End') {
    nextIdx = menuItems.length - 1;
  }

  if (nextIdx !== null) {
    event.preventDefault();
    menuItems[nextIdx]?.focus?.();
  }
};

const handleSelectItem = (item) => {
  if (!item || item.disabled) return;
  emit('select', item);
  if (typeof item.onSelect === 'function') {
    item.onSelect(item);
  }
  close(true);
};

const handleClickOutside = (event) => {
  const target = event.target;
  if (containerRef.value?.contains(target)) return;
  if (menuRef.value?.contains(target)) return;
  close(false);
};

watch(isOpen, (val) => {
  if (typeof document === 'undefined') return;
  if (val) {
    document.addEventListener('click', handleClickOutside, true);
  } else {
    document.removeEventListener('click', handleClickOutside, true);
  }
});

onUnmounted(() => {
  releaseLayer();
  if (typeof document !== 'undefined') {
    document.removeEventListener('click', handleClickOutside, true);
  }
});

defineExpose({
  open,
  close,
  toggle,
  isOpen,
});
</script>
