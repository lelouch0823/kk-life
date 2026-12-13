<template>
  <Modal v-model="isOpen" :title="t('keyboardShortcuts.title')" size="2xl" body-class="!p-0">
    <!-- 快捷键列表 -->
    <div class="divide-y divide-(--border-color)">
      <div v-for="group in groupedShortcuts" :key="group.category" class="px-6 py-4">
        <!-- 分类标题 -->
        <h3 class="mb-3 text-xs font-semibold tracking-wider text-(--text-muted) uppercase">
          {{ group.label }}
        </h3>

        <!-- 快捷键列表 -->
        <div class="space-y-2">
          <div
            v-for="shortcut in group.items"
            :key="shortcut.id"
            class="flex items-center justify-between"
          >
            <span class="text-sm text-(--text-main)">
              {{ getShortcutLabel(shortcut) }}
            </span>
            <div class="flex items-center gap-1">
              <!-- 修饰键 -->
              <kbd
                v-for="mod in getModifiers(shortcut)"
                :key="mod"
                class="inline-flex h-6 min-w-[24px] items-center justify-center rounded bg-(--bg-muted) px-1.5 font-mono text-xs text-(--text-secondary)"
              >
                {{ mod }}
              </kbd>
              <!-- 主键 -->
              <kbd
                class="inline-flex h-6 min-w-[24px] items-center justify-center rounded bg-(--bg-muted) px-1.5 font-mono text-xs text-(--text-secondary)"
              >
                {{ formatKey(shortcut.key) }}
              </kbd>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 底部提示 -->
    <template #footer>
      <div class="flex w-full items-center justify-between">
        <p class="text-xs text-(--text-muted)">
          {{ t('keyboardShortcuts.description') }}
        </p>
        <AppButton variant="ghost" size="sm" @click="close">
          {{ t('common.cancel') }}
        </AppButton>
      </div>
    </template>
  </Modal>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useKeyboardShortcuts, isMacPlatform } from '@/composables/useKeyboardShortcuts';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';

const { t } = useI18n();
const { shortcuts } = useKeyboardShortcuts();

// 帮助弹窗状态（通过快捷键系统控制）
const isOpen = defineModel({ type: Boolean, default: false });

const categoryOrder = ['general', 'navigation', 'actions', 'editing'];

const groupedShortcuts = computed(() => {
  const groups = new Map();

  for (const cat of categoryOrder) {
    groups.set(cat, []);
  }

  for (const shortcut of shortcuts.value) {
    const cat = shortcut.category || 'general';
    if (groups.has(cat)) {
      groups.get(cat).push(shortcut);
    }
  }

  return categoryOrder
    .filter((cat) => groups.get(cat).length > 0)
    .map((cat) => ({
      category: cat,
      label: t(`keyboardShortcuts.category.${cat}`),
      items: groups.get(cat),
    }));
});

// 优先按 i18nKey 动态翻译，确保切换语言时文案实时更新
const getShortcutLabel = (shortcut) => {
  if (shortcut.i18nKey) {
    return t(shortcut.i18nKey, shortcut.description);
  }
  return shortcut.description;
};

// 获取修饰键显示文本（兼容 mod 与显式 meta/ctrl）
const getModifiers = (shortcut) => {
  const mods = [];
  const isMac = isMacPlatform();

  if (shortcut.modifiers.mod) {
    mods.push(isMac ? '⌘' : 'Ctrl');
  }
  if (shortcut.modifiers.meta) {
    mods.push(isMac ? '⌘' : 'Meta');
  }
  if (shortcut.modifiers.ctrl) {
    mods.push('Ctrl');
  }
  if (shortcut.modifiers.shift) {
    mods.push('Shift');
  }
  if (shortcut.modifiers.alt) {
    mods.push(isMac ? '⌥' : 'Alt');
  }
  return mods;
};

const formatKey = (key) => {
  const keyMap = {
    '/': '/',
    '?': '?',
    escape: 'Esc',
    enter: 'Enter',
    ' ': 'Space',
  };
  return keyMap[key] || key.toUpperCase();
};

const close = () => {
  isOpen.value = false;
};
</script>
