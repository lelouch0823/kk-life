<template>
  <Teleport to="body">
    <transition
      enter-active-class="transition ease-out-expo duration-200"
      enter-from-class="opacity-0"
      enter-to-class="opacity-100"
      leave-active-class="transition duration-150"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <div
        v-if="isOpen"
        class="fixed inset-0 z-[200] flex items-start justify-center bg-(--color-overlay-dim) px-4 pt-[20vh]"
        :style="{ zIndex: paletteZIndex }"
        @click.self="close"
      >
        <transition
          enter-active-class="transition ease-out-expo duration-200"
          enter-from-class="opacity-0 scale-[0.97] translate-y-3"
          enter-to-class="opacity-100 scale-100 translate-y-0"
          leave-active-class="transition duration-150"
          leave-from-class="opacity-100 scale-100 translate-y-0"
          leave-to-class="opacity-0 scale-[0.97] translate-y-2"
        >
          <div
            v-if="isOpen"
            role="dialog"
            aria-modal="true"
            :aria-label="t('commandPalette.title')"
            class="w-full max-w-2xl overflow-hidden rounded-xl border border-(--border-color) bg-(--color-modal-bg) shadow-2xl"
            @keydown="handleKeydown"
          >
            <!-- 搜索输入框 -->
            <div
              class="flex items-center gap-3 border-b border-(--border-color) px-4 py-3"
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
                :aria-label="t('commandPalette.placeholder')"
                :placeholder="t('commandPalette.placeholder')"
                class="flex-1 bg-transparent text-sm text-(--text-main) outline-none placeholder:opacity-50"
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

            <!-- 结果列表 -->
            <div
              ref="resultsContainer"
              class="max-h-[50vh] overflow-y-auto overscroll-contain"
            >
              <!-- 空状态 -->
              <div
                v-if="allResults.length === 0 && query.trim()"
                class="flex flex-col items-center justify-center py-10"
              >
                <AppIcon
                  name="magnifying-glass"
                  class="mb-3 size-10 text-(--text-muted)"
                />
                <p class="text-sm font-medium text-(--text-secondary)">
                  {{ t('commandPalette.noResults') }}
                </p>
                <p class="mt-1 text-xs text-(--text-muted)">
                  {{ t('commandPalette.noResultsDesc') }}
                </p>
              </div>

              <!-- 无查询时显示所有命令 -->
              <template v-if="allResults.length > 0">
                <template v-for="(group, groupIndex) in groupedResults" :key="group.category">
                  <!-- 分组标题 -->
                  <div
                    class="sticky top-0 z-10 bg-(--bg-muted) px-4 py-1.5 text-xs font-medium tracking-wider text-(--text-muted) uppercase"
                  >
                    {{ t(`commandPalette.categories.${group.category}`) }}
                  </div>
                  <!-- 命令项 -->
                  <button
                    v-for="(item, itemIndex) in group.items"
                    :key="item.id"
                    type="button"
                    class="flex w-full items-center gap-3 px-4 py-2.5 text-left text-sm text-(--text-main) transition-colors"
                    :class="getGlobalIndex(groupIndex, itemIndex) === selectedIndex ? 'bg-(--bg-active)' : 'bg-transparent'"
                    @click="handleItemClick(item)"
                    @mouseenter="selectedIndex = getGlobalIndex(groupIndex, itemIndex)"
                  >
                    <AppIcon
                      :name="item.icon"
                      class="size-5 shrink-0 text-(--text-secondary)"
                    />
                    <div class="min-w-0 flex-1">
                      <div class="truncate font-medium">{{ item.title }}</div>
                      <div
                        v-if="item.subtitle"
                        class="truncate text-xs text-(--text-muted)"
                      >
                        {{ item.subtitle }}
                      </div>
                    </div>
                    <span
                      v-if="item.badge"
                      class="shrink-0 rounded-full bg-(--bg-secondary) px-2 py-0.5 text-xs font-medium text-(--text-secondary)"
                    >
                      {{ item.badge }}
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
                <kbd
                  class="inline-block rounded border border-(--border-color) px-1 py-0.5 text-xs"
                >
                  &uarr;
                </kbd>
                <kbd
                  class="inline-block rounded border border-(--border-color) px-1 py-0.5 text-xs"
                >
                  &darr;
                </kbd>
                {{ t('commandPalette.hints.navigate') }}
              </span>
              <span class="flex items-center gap-1">
                <kbd
                  class="inline-block rounded border border-(--border-color) px-1 py-0.5 text-xs"
                >
                  &crarr;
                </kbd>
                {{ t('commandPalette.hints.select') }}
              </span>
              <span class="flex items-center gap-1">
                <kbd
                  class="inline-block rounded border border-(--border-color) px-1 py-0.5 text-xs"
                >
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
import AppIcon from '@/components/ui/AppIcon.vue';

const {
  isOpen,
  query,
  selectedIndex,
  isSearching,
  allResults,
  close,
  moveUp,
  moveDown,
  executeSelected,
} = useCommandPalette();
const { t } = useI18n();

// 注册进弹窗栈：获得"栈顶"语义（下方 Modal 不再响应 Esc）与滚动锁
const { generateModalId, register, unregister, getZIndex } = useModalStack();
const paletteId = generateModalId();

const searchInput = ref(null);
const resultsContainer = ref(null);
// 记录打开前的焦点元素，关闭时归还（⌘K 从任意位置呼出）
let previouslyFocusedElement = null;

const paletteZIndex = computed(() => getZIndex(paletteId));

// 将 allResults 按 category 分组
const groupedResults = computed(() => {
  const groups = new Map();

  for (const item of allResults.value) {
    const category =
      item.type === 'command' ? item.data.category : getCategoryFromType(item.data.type);
    if (!groups.has(category)) {
      groups.set(category, { category, items: [] });
    }
    const group = groups.get(category);
    group.items.push({
      id: item.data.id,
      title: item.type === 'command' ? item.data.label : item.data.title,
      subtitle: item.type === 'command' ? item.data.subtitle : item.data.subtitle,
      icon: item.data.icon,
      badge: item.type === 'search' ? getCategoryFromType(item.data.type) : null,
      _item: item,
    });
  }

  return Array.from(groups.values());
});

// 计算全局索引
const flatIndexMap = computed(() => {
  const map = [];
  for (let gi = 0; gi < groupedResults.value.length; gi++) {
    for (let ii = 0; ii < groupedResults.value[gi].items.length; ii++) {
      map.push({ gi, ii });
    }
  }
  return map;
});

const getGlobalIndex = (groupIndex, itemIndex) => {
  return flatIndexMap.value.findIndex((m) => m.gi === groupIndex && m.ii === itemIndex);
};

function getCategoryFromType(type) {
  if (type === 'file') return 'files';
  if (type === 'product') return 'products';
  if (type === 'order') return 'orders';
  if (type === 'customer') return 'customers';
  return 'actions';
}

function handleItemClick(item) {
  const original = item._item;
  if (original.type === 'command') {
    original.data.action();
  } else {
    original.data.action();
  }
  close();
}

// 打开时聚焦输入框；注册弹窗栈并保存焦点
watch(isOpen, (val) => {
  if (val) {
    previouslyFocusedElement = document.activeElement;
    register(paletteId);
    nextTick(() => {
      searchInput.value?.focus();
    });
  } else {
    unregister(paletteId);
    if (previouslyFocusedElement && typeof previouslyFocusedElement.focus === 'function') {
      previouslyFocusedElement.focus();
      previouslyFocusedElement = null;
    }
  }
});

onUnmounted(() => {
  unregister(paletteId);
});

// 滚动到选中项
watch(selectedIndex, () => {
  nextTick(() => {
    const container = resultsContainer.value;
    if (!container) return;
    const buttons = container.querySelectorAll('button');
    const selected = buttons[selectedIndex.value];
    if (selected) {
      selected.scrollIntoView({ block: 'nearest' });
    }
  });
});

// 处理键盘事件（防止在输入框中拦截）
const handleKeydown = (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    // 面板已注册为弹窗栈顶，仍需阻断冒泡，避免下层 Modal 的 document 监听重复关闭
    e.stopPropagation();
    close();
    return;
  }

  // Tab 焦点陷阱：焦点逃出面板后再按 Esc 不会经过面板容器（面板关不掉），
  // 且底层页面可被 Tab 触达——与 Modal.vue 的循环逻辑保持一致
  if (e.key === 'Tab') {
    const dialogEl = e.currentTarget;
    const focusableEls = Array.from(
      dialogEl.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    );
    if (focusableEls.length === 0) return;
    const first = focusableEls[0];
    const last = focusableEls.at(-1);
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
};

// 注意：全局 ⌘K / Ctrl+K 快捷键已由 App.vue 的键盘快捷键系统统一处理，
// 此处不再重复注册 document.addEventListener，避免重复触发。
</script>
