<template>
  <nav
    class="flex flex-row gap-1.5 overflow-x-auto pb-1 lg:flex-col lg:gap-1 lg:overflow-visible lg:pb-0"
    role="tablist"
    aria-label="Settings navigation"
  >
    <AppButton
      v-for="item in items"
      :key="item.id"
      variant="ghost"
      role="tab"
      :aria-selected="currentTab === item.id ? 'true' : 'false'"
      class="group !inline-flex !h-auto shrink-0 !justify-start !gap-2 !rounded-lg !px-3 !py-2 !text-left text-sm font-medium whitespace-nowrap transition-all duration-200 lg:!flex lg:!w-full lg:!gap-2.5 lg:!py-2.5"
      :class="[
        currentTab === item.id
          ? 'text-primary !bg-(--color-primary-bg) shadow-sm ring-1 ring-(--color-primary-light) ring-inset'
          : 'text-(--text-secondary) hover:!bg-(--bg-hover) hover:!text-primary',
      ]"
      @click="$emit('update:currentTab', item.id)"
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
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

defineProps({
  items: {
    type: Array,
    required: true,
  },
  currentTab: {
    type: String,
    required: true,
  },
});

defineEmits(['update:currentTab']);
</script>
