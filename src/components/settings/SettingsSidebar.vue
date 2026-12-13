<template>
  <nav
    class="flex flex-row gap-1.5 overflow-x-auto pb-1 lg:flex-col lg:gap-1 lg:overflow-visible lg:pb-0"
    role="tablist"
    :aria-label="t('settings.navigation', '设置导航')"
    @keydown="handleKeydown"
  >
    <AppButton
      v-for="(item, index) in items"
      :id="`settings-tab-${item.id}`"
      :key="item.id"
      ref="tabRefs"
      variant="ghost"
      role="tab"
      :tabindex="currentTab === item.id ? 0 : -1"
      :aria-selected="currentTab === item.id ? 'true' : 'false'"
      :aria-controls="`settings-panel-${item.id}`"
      class="group !inline-flex !h-auto shrink-0 !justify-start !gap-2 !rounded-lg !px-3 !py-2 !text-left text-sm font-medium whitespace-nowrap transition-all duration-200 lg:!flex lg:!w-full lg:!gap-2.5 lg:!py-2.5"
      :class="[
        currentTab === item.id
          ? 'text-primary !bg-(--color-primary-bg) shadow-sm ring-1 ring-(--color-primary-light) ring-inset'
          : 'text-(--text-secondary) hover:!bg-(--bg-hover) hover:!text-primary',
      ]"
      @click="$emit('update:currentTab', item.id)"
      @focus="focusedIndex = index"
    >
      <AppIcon
        :name="item.icon"
        class="size-4 shrink-0 transition-colors lg:size-5"
        :class="[
          currentTab === item.id
            ? 'text-primary'
            : 'group-hover:text-primary text-(--text-muted)',
        ]"
      />
      <span>{{ item.label }}</span>
      <span
        v-if="item.badge"
        class="rounded-full bg-(--color-info-bg) px-1.5 py-0.5 text-[11px] font-medium text-(--color-info-text) lg:ml-auto lg:px-2 lg:text-xs"
      >
        {{ item.badge }}
      </span>
    </AppButton>
  </nav>
</template>

<script setup>
import { ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  items: {
    type: Array,
    required: true,
  },
  currentTab: {
    type: String,
    required: true,
  },
});

const emit = defineEmits(['update:currentTab']);
const { t } = useI18n();
const tabRefs = ref([]);
const focusedIndex = ref(0);

const focusAndSelect = (index) => {
  const list = props.items || [];
  if (!list.length) return;
  const normalized = (index + list.length) % list.length;
  emit('update:currentTab', list[normalized].id);
  const target = tabRefs.value?.[normalized];
  const el = target?.$el || target;
  if (el && typeof el.focus === 'function') {
    el.focus();
  }
};

const handleKeydown = (e) => {
  const list = props.items || [];
  if (!list.length) return;
  const currentIdx = Math.max(
    0,
    list.findIndex((item) => item.id === props.currentTab)
  );
  if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
    e.preventDefault();
    focusAndSelect(currentIdx + 1);
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
    e.preventDefault();
    focusAndSelect(currentIdx - 1);
  } else if (e.key === 'Home') {
    e.preventDefault();
    focusAndSelect(0);
  } else if (e.key === 'End') {
    e.preventDefault();
    focusAndSelect(list.length - 1);
  }
};
</script>
