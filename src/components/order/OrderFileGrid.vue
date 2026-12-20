<template>
  <div class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4">
    <div v-if="files && files.length > 0">
      <h3 class="mb-3 text-sm font-medium text-(--text-main)">{{ t('order.detail.images') }}</h3>
      <div class="grid grid-cols-3 gap-2 sm:grid-cols-4">
        <div
          v-for="file in files"
          :key="file.id"
          role="button"
          tabindex="0"
          class="aspect-square cursor-pointer overflow-hidden rounded-lg bg-(--sales-photo-bg,var(--bg-muted)) p-1 transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
          @click="$emit('preview', file)"
          @keydown.enter.prevent="$emit('preview', file)"
          @keydown.space.prevent="$emit('preview', file)"
        >
          <AppImage
            :src="file.url"
            :alt="file.name || t('order.files', '订单文件')"
            :blurhash="file.blurhash"
            fit="contain"
            class="size-full"
            rounded="none"
          />
        </div>
      </div>
    </div>
    <div v-else class="flex flex-col items-center justify-center py-8 text-center">
      <AppIcon name="photo" class="mb-2 size-12 stroke-[1.5] text-(--text-secondary)/40" />
      <p class="text-sm text-(--text-secondary)">{{ t('order.detail.noImages') }}</p>
    </div>
  </div>
</template>

<script setup>
import { useI18n } from '@/composables/useI18n';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

defineProps({
  files: {
    type: Array,
    default: () => [],
  },
});

defineEmits(['preview']);

const { t } = useI18n();
</script>
