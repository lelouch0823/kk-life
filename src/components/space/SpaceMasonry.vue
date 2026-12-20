<template>
  <div class="mx-auto max-w-7xl px-4 py-6 pb-20 sm:px-6 lg:px-8">
    <!-- Header -->
    <div class="mb-8 flex flex-wrap items-end justify-between gap-3">
      <div class="min-w-0 flex-1">
        <h1 class="break-words text-2xl font-bold text-(--text-main)">{{ space.name }}</h1>
        <p v-if="space.description" class="mt-2 text-(--text-secondary)">{{ space.description }}</p>

        <div class="mt-4 flex items-center gap-4 text-sm text-(--text-secondary)">
          <span>{{ space.fileCount ?? spaceFiles.length }} {{ t('spacePublic.files') }}</span>
          <span>{{ space.viewCount ?? 0 }} {{ t('spacePublic.views') }}</span>
        </div>
      </div>

      <AppButton
        v-if="hasFiles"
        :disabled="downloading"
        variant="primary"
        @click="handleDownloadAll"
      >
        <template #icon-left>
          <AppIcon v-if="downloading" name="spinner" class="size-4 animate-spin" />
          <AppIcon v-else name="arrow-down-tray" class="size-4" />
        </template>
        {{
          downloading
            ? `${t('spacePublic.packing')} ${downloadProgress}%`
            : t('spacePublic.downloadAllSimple')
        }}
      </AppButton>
    </div>

    <!-- Masonry Grid -->
    <div class="masonry-grid">
      <div
        v-for="(file, index) in spaceFiles"
        :key="file.id || file.url || index"
        role="button"
        tabindex="0"
        class="group relative mb-4 cursor-pointer break-inside-avoid overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-muted) transition-[border-color,box-shadow] hover:border-(--border-hover) hover:shadow-lg focus-visible:ring-2 focus-visible:ring-primary/40"
        @click="handleItemClick(file)"
        @keydown.enter.prevent="handleItemClick(file)"
        @keydown.space.prevent="handleItemClick(file)"
      >
        <!-- Image -->
        <AppImage
          v-if="isImage(file)"
          :src="file.url"
          :alt="file.originalName || file.name || t('space.masonry.spaceImage')"
          :blurhash="file.blurhash"
          fit="cover"
          class="masonry-image h-auto w-full"
          rounded="none"
        />

        <!-- Other Files -->
        <div
          v-else
          class="flex aspect-square w-full flex-col items-center justify-center bg-(--bg-muted)"
        >
          <span class="mb-2 text-xs font-bold text-(--text-muted) uppercase">{{
            getFileExt(file.name)
          }}</span>
          <span class="w-full truncate px-2 text-center text-xs text-(--text-secondary)">{{
            file.originalName || file.name || t('spacePublic.unnamedFile')
          }}</span>
        </div>

        <!-- Overlay -->
        <div
          class="absolute inset-0 flex items-end bg-(--color-overlay-dim) p-3 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
        >
          <span class="w-full truncate text-xs font-medium text-(--color-overlay-ink)">{{
            file.originalName || file.name || t('spacePublic.unnamedFile')
          }}</span>
        </div>
      </div>
    </div>

    <!-- Empty State -->
    <div v-if="spaceFiles.length === 0" class="py-20 text-center text-(--text-secondary)">
      <p>{{ t('spacePublic.noContent') }}</p>
    </div>

    <!-- 共享 Lightbox：仅浏览图片集合，非图片项直接打开预览/下载 -->
    <Lightbox
      :visible="lightbox.visible"
      :current-file="lightbox.file"
      :current-index="lightbox.index"
      :total="imageFiles.length"
      @close="closeLightbox"
      @prev="prevFile"
      @next="nextFile"
    />
  </div>
</template>

<script setup>
import { ref, computed } from 'vue';
import { isImage } from '@/utils/formatters';
import { openInNewTab } from '@/utils/browser';
import { useBatchDownload } from '@/composables/useBatchDownload';
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Lightbox from '@/components/ui/Lightbox.vue';

const props = defineProps({
  space: { type: Object, required: true },
  downloadFetcher: { type: Function, default: null },
});

const { t } = useI18n();

const { downloading, downloadProgress, downloadAll } = useBatchDownload();
const lightbox = ref({ visible: false, file: null, index: 0 });

const spaceFiles = computed(() => (Array.isArray(props.space?.files) ? props.space.files : []));
const imageFiles = computed(() => spaceFiles.value.filter((f) => isImage(f)));
const hasFiles = computed(() => spaceFiles.value.length > 0);

const getFileExt = (name) => {
  const safe = String(name || '');
  const parts = safe.split('.');
  return parts.length > 1 ? parts.pop().toUpperCase() : 'FILE';
};

const handleItemClick = (file) => {
  if (!file) return;
  if (isImage(file)) {
    const imgIdx = imageFiles.value.findIndex((item) => item === file || item.id === file.id);
    const safeIdx = imgIdx >= 0 ? imgIdx : 0;
    lightbox.value = { visible: true, file: imageFiles.value[safeIdx] || file, index: safeIdx };
  } else if (file.url) {
    openInNewTab(file.url);
  }
};

const closeLightbox = () => {
  lightbox.value = { visible: false, file: null, index: 0 };
};

const prevFile = () => {
  if (lightbox.value.index > 0) {
    const index = lightbox.value.index - 1;
    lightbox.value = { visible: true, file: imageFiles.value[index], index };
  }
};

const nextFile = () => {
  if (lightbox.value.index < imageFiles.value.length - 1) {
    const index = lightbox.value.index + 1;
    lightbox.value = { visible: true, file: imageFiles.value[index], index };
  }
};

const handleDownloadAll = () => {
  downloadAll(spaceFiles.value, props.space.name, { fetcher: props.downloadFetcher });
};
</script>

<style scoped>
:deep(.masonry-image .app-image__img) {
  transition: transform 0.5s ease;
}

@media (hover: hover) {
  .group:hover :deep(.masonry-image .app-image__img) {
    transform: scale(1.05);
  }
}

@media (prefers-reduced-motion: reduce) {
  :deep(.masonry-image .app-image__img) {
    transition: none;
  }

  .group:hover :deep(.masonry-image .app-image__img) {
    transform: none;
  }
}

.masonry-grid {
  column-count: 2;
  column-gap: 1rem;
}

@media (min-width: 640px) {
  .masonry-grid {
    column-count: 3;
  }
}
@media (min-width: 1024px) {
  .masonry-grid {
    column-count: 4;
  }
}
@media (min-width: 1280px) {
  .masonry-grid {
    column-count: 5;
  }
}
</style>
