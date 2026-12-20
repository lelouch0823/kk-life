<template>
  <Teleport to="body">
    <transition
      enter-active-class="transition-opacity ease-out-expo duration-200 motion-reduce:transition-none"
      enter-from-class="opacity-0"
      enter-to-class="opacity-100"
      leave-active-class="transition-opacity duration-150 motion-reduce:transition-none"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <div
        v-if="isOpen"
        class="fixed inset-0 flex items-start justify-center bg-(--color-overlay-dim) px-4 pt-[max(calc(env(safe-area-inset-top,0px)+1rem),10dvh)] sm:pt-[20dvh]"
        :style="{ zIndex: paletteZIndex }"
        @click.self="close"
      >
        <transition
          enter-active-class="transition-[transform,opacity] ease-out-expo duration-200 motion-reduce:transition-none"
          enter-from-class="opacity-0 scale-[0.97] translate-y-3 motion-reduce:translate-y-0 motion-reduce:scale-100"
          enter-to-class="opacity-100 scale-100 translate-y-0"
          leave-active-class="transition-[transform,opacity] duration-150 motion-reduce:transition-none"
          leave-from-class="opacity-100 scale-100 translate-y-0"
          leave-to-class="opacity-0 scale-[0.97] translate-y-2 motion-reduce:translate-y-0 motion-reduce:scale-100"
        >
          <div
            v-if="isOpen"
            ref="dialogRef"
            role="dialog"
            aria-modal="true"
            tabindex="-1"
            :aria-label="t('commandPalette.title')"
            class="w-full max-w-2xl overflow-hidden rounded-xl border border-(--border-color) bg-(--color-modal-bg) shadow-2xl focus:outline-none"
          >
            <!-- 搜索输入框（标准 combobox + listbox 关联，focus-within 可见焦点环 + WCAG AA placeholder 对比度） -->
            <div
              class="flex items-center gap-3 border-b border-(--border-color) px-4 py-3 focus-within:ring-2 focus-within:ring-(--color-focus-ring,var(--color-primary))/35 focus-within:ring-inset"
            >
              <AppIcon
                name="magnifying-glass"
                class="size-5 shrink-0 text-(--text-muted)"
                :class="isSearching ? 'animate-pulse' : ''"
              />
              <input
                ref="searchInput"
                v-model="query"
                type="text"
                role="combobox"
                aria-autocomplete="list"
                :aria-expanded="isOpen ? 'true' : 'false'"
                aria-controls="command-palette-listbox"
                :aria-activedescendant="activeOptionId"
                :aria-label="t('commandPalette.placeholder')"
                :placeholder="t('commandPalette.placeholder')"
                class="flex-1 bg-transparent text-base text-(--text-main) placeholder:text-(--text-muted) focus:outline-none sm:text-sm"
                @keydown.down.prevent="moveDown"
                @keydown.up.prevent="moveUp"
                @keydown.enter.prevent="executeSelected"
                @keydown.escape.prevent.stop="close"
              />
              <kbd
                class="hidden rounded border border-(--border-color) bg-(--bg-muted) px-1.5 py-0.5 text-xs font-medium text-(--text-muted) sm:inline-block"
              >
                ESC
              </kbd>
            </div>

            <!-- 结果列表（与 useCommandPalette.flatOrderedItems 共享单一顺序真源） -->
            <div
              id="command-palette-listbox"
              ref="resultsContainer"
              role="listbox"
              :aria-label="t('commandPalette.title')"
              class="max-h-[55dvh] overflow-y-auto overscroll-contain sm:max-h-[50dvh]"
            >
              <!-- 空状态 -->
              <div
                v-if="flatOrderedItems.length === 0 && query.trim()"
                class="flex flex-col items-center justify-center py-10"
              >
                <AppIcon name="magnifying-glass" class="mb-3 size-10 text-(--text-muted)" />
                <p class="text-sm font-medium text-(--text-secondary)">
                  {{ t('commandPalette.noResults') }}
                </p>
                <p class="mt-1 text-xs text-(--text-muted)">
                  {{ t('commandPalette.noResultsDesc') }}
                </p>
              </div>

              <!-- 有结果时按统一顺序分组展示 -->
              <template v-if="flatOrderedItems.length > 0">
                <template v-for="group in groupedResults" :key="group.category">
                  <div
                    role="presentation"
                    class="sticky top-0 z-10 bg-(--bg-muted) px-4 py-1.5 text-xs font-medium tracking-wider text-(--text-muted) uppercase"
                  >
                    {{ t(`commandPalette.categories.${group.category}`) }}
                  </div>
                  <button
                    v-for="item in group.items"
                    :id="getOptionId(item.flatIndex)"
                    :key="item.id"
                    type="button"
                    role="option"
                    :aria-selected="item.flatIndex === selectedIndex ? 'true' : 'false'"
                    :data-flat-index="item.flatIndex"
                    class="flex w-full items-center gap-3 px-4 py-2.5 text-left text-sm text-(--text-main) transition-colors"
                    :class="item.flatIndex === selectedIndex ? 'bg-(--bg-active)' : 'bg-transparent'"
                    @click="executeItem(item)"
                    @mouseenter="selectedIndex = item.flatIndex"
                  >
                    <AppIcon :name="item.icon" class="size-5 shrink-0 text-(--text-secondary)" />
                    <div class="min-w-0 flex-1">
                      <div class="truncate font-medium">{{ item.title }}</div>
                      <div v-if="item.subtitle" class="truncate text-xs text-(--text-muted)">
                        {{ item.subtitle }}
                      </div>
                    </div>
                    <span
                      v-if="item.badgeKey"
                      class="shrink-0 rounded-full bg-(--bg-secondary) px-2 py-0.5 text-xs font-medium text-(--text-secondary)"
                    >
                      {{ t(item.badgeKey) }}
                    </span>
                  </button>
                </template>
              </template>
            </div>

            <!-- 底部提示 -->
            <div
              class="flex items-center gap-4 border-t border-(--border-color) bg-(--bg-muted) px-4 py-2 text-xs text-(--text-muted)"
            >
              <span class="flex items-center gap-1">
                <kbd class="inline-block rounded border border-(--border-color) px-1 py-0.5 text-xs">
                  &uarr;
                </kbd>
                <kbd class="inline-block rounded border border-(--border-color) px-1 py-0.5 text-xs">
                  &darr;
                </kbd>
                {{ t('commandPalette.hints.navigate') }}
              </span>
              <span class="flex items-center gap-1">
                <kbd class="inline-block rounded border border-(--border-color) px-1 py-0.5 text-xs">
                  &crarr;
                </kbd>
                {{ t('commandPalette.hints.select') }}
              </span>
              <span class="flex items-center gap-1">
                <kbd class="inline-block rounded border border-(--border-color) px-1 py-0.5 text-xs">
                  Esc
                </kbd>
                {{ t('commandPalette.hints.close') }}
              </span>
            </div>
          </div>
        </transition>
      </div>
    </transition>
  </Teleport>
</template>

<script setup>
import { ref, watch, nextTick, computed, onUnmounted } from 'vue';
import { useCommandPalette } from '@/composables/useCommandPalette';
import { useI18n } from '@/composables/useI18n';
import { useModalStack } from '@/composables/useModalStack';
import { useFocusTrap } from '@/composables/useFocusTrap';
import AppIcon from '@/components/ui/AppIcon.vue';

const {
  isOpen,
  query,
  selectedIndex,
  isSearching,
  groupedResults,
  flatOrderedItems,
  close,
  moveUp,
  moveDown,
  executeItem,
  executeSelected,
} = useCommandPalette();
const { t } = useI18n();

// 通过统一分层浮层栈注册：失焦时仍由栈顶全局 Escape 分发关闭，且自动获得滚动锁与正确 z-index
const { generateModalId, registerLayer, unregister, getZIndex, isTopLayer } = useModalStack();
const paletteId = generateModalId();

const dialogRef = ref(null);
const searchInput = ref(null);
const resultsContainer = ref(null);

const paletteZIndex = computed(() => getZIndex(paletteId, 'modal'));

const getOptionId = (flatIndex) => `command-palette-option-${flatIndex}`;

const activeOptionId = computed(() => {
  if (flatOrderedItems.value.length === 0) return undefined;
  return getOptionId(selectedIndex.value);
});

useFocusTrap({
  active: isOpen,
  getContainer: () => dialogRef.value,
  autoFocus: 'first',
  isTopGuard: () => isTopLayer(paletteId),
});

watch(isOpen, (val) => {
  if (val) {
    registerLayer({
      id: paletteId,
      band: 'modal',
      lockScroll: true,
      onEscape: () => close(),
    });
    nextTick(() => {
      searchInput.value?.focus();
    });
  } else {
    unregister(paletteId);
  }
});

onUnmounted(() => {
  unregister(paletteId);
});

// 滚动到当前激活选项
watch(selectedIndex, (idx) => {
  nextTick(() => {
    const container = resultsContainer.value;
    if (!container) return;
    const selected = container.querySelector(`[data-flat-index="${idx}"]`);
    if (selected && typeof selected.scrollIntoView === 'function') {
      selected.scrollIntoView({ block: 'nearest' });
    }
  });
});
</script>
