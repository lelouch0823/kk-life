<template>
  <div class="mx-auto max-w-7xl px-4 py-6 pb-20 sm:px-6 lg:px-8">
    <!-- Header -->
    <div class="mb-8 flex flex-wrap items-end justify-between gap-3">
      <div class="min-w-0 flex-1">
        <h1 class="break-words text-2xl font-bold text-(--text-main)">{{ space.name }}</h1>
        <p v-if="space.description" class="mt-2 text-(--text-secondary)">{{ space.description }}</p>

        <div class="mt-4 flex items-center gap-4 text-sm text-(--text-secondary)">
          <span>{{ space.fileCount }} {{ t('spacePublic.files') }}</span>
          <span>{{ space.viewCount }} {{ t('spacePublic.views') }}</span>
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
        v-for="(file, index) in space.files"
        :key="file.id"
        role="button"
        tabindex="0"
        class="group relative mb-4 cursor-pointer break-inside-avoid overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-muted) transition-all hover:border-(--border-hover) hover:shadow-lg focus-visible:ring-2 focus-visible:ring-primary/40"
        @click="openLightbox(index)"
        @keydown.enter.prevent="openLightbox(index)"
        @keydown.space.prevent="openLightbox(index)"
      >
        <!-- Image -->
        <AppImage
          v-if="isImage(file)"
          :src="file.url"
          :alt="file.name"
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
            file.name.split('.').pop()
          }}</span>
          <span class="w-full truncate px-2 text-center text-xs text-(--text-secondary)">{{
            file.originalName || file.name
          }}</span>
        </div>

        <!-- Overlay -->
        <div
          class="absolute inset-0 flex items-end bg-(--color-overlay-dim) p-3 opacity-0 transition-opacity group-hover:opacity-100"
        >
          <span class="w-full truncate text-xs font-medium text-(--text-inverse)">{{
            file.name
          }}</span>
        </div>
      </div>
    </div>

    <!-- Empty State -->
    <div v-if="space.files.length === 0" class="py-20 text-center text-(--text-secondary)">
      <p>{{ t('spacePublic.noContent') }}</p>
    </div>

    <!-- 共享 Lightbox：Esc 栈顶语义、焦点陷阱/归还、body 滚动锁、
         左右导航与缩放工具条全部由基础组件提供（此前自研灯箱缺
         导航与滚动锁，行为与 Gallery/FileManager 不一致） -->
    <Lightbox
      :visible="lightbox.visible"
      :current-file="lightbox.file"
      :current-index="lightbox.index"
      :total="space.files.length"
      @close="closeLightbox"
      @prev="prevFile"
      @next="nextFile"
    />
  </div>
</template>

<script setup>
import { ref, computed } from 'vue';
import { isImage } from '@/utils/formatters';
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

const hasFiles = computed(() => props.space.files && props.space.files.length > 0);

const openLightbox = (index) => {
  lightbox.value = { visible: true, file: props.space.files[index], index };
};

const closeLightbox = () => {
  lightbox.value = { visible: false, file: null, index: 0 };
};

// 与 Gallery/Space 一致：到边界即停，不做循环绕回
const prevFile = () => {
  if (lightbox.value.index > 0) {
    const index = lightbox.value.index - 1;
    lightbox.value = { visible: true, file: props.space.files[index], index };
  }
};

const nextFile = () => {
  if (lightbox.value.index < props.space.files.length - 1) {
    const index = lightbox.value.index + 1;
    lightbox.value = { visible: true, file: props.space.files[index], index };
  }
};

const handleDownloadAll = () => {
  downloadAll(props.space.files, props.space.name, { fetcher: props.downloadFetcher });
};
</script>

<style scoped>
:deep(.masonry-image .app-image__img) {
  @apply transition-transform duration-500 group-hover:scale-105;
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
