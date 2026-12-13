<template>
  <div class="h-full">
    <!-- 有文件时显示网格 -->
    <div
      v-if="files.length > 0 || productImages.length > 0"
      class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 lg:gap-4"
    >
      <!-- Product Images (Read-only) -->
      <div
        v-for="(imgSrc, index) in productImages"
        :key="imgSrc || `product-img-${index}`"
        class="group relative aspect-square overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-muted)"
      >
        <AppImage
          :src="imgSrc"
          :alt="t('space.mediaGrid.productImageN', '商品图 {n}', { n: index + 1 })"
          class="size-full opacity-90 transition-opacity hover:opacity-100"
          fit="cover"
          rounded="none"
        />
        <!-- 商品图标记 -->
        <div
          class="bg-primary/90 absolute top-2 left-2 rounded-full px-2 py-0.5 text-xs text-(--text-inverse) shadow-sm backdrop-blur-sm"
        >
          {{ t('product.text.image') }}
        </div>
      </div>

      <!-- Space Files (Draggable via useDragSort: desktop + touch) -->
      <div
        v-for="(file, index) in localFiles"
        :key="file.id"
        :data-sortable-index="index"
        class="group relative aspect-square cursor-grab overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-muted) transition-all hover:shadow-md active:cursor-grabbing"
        :class="getDragClass(index)"
        draggable="true"
        @dragstart="handleDragStart(index, $event)"
        @dragover.prevent="handleDragOver(index)"
        @dragleave="handleDragLeave"
        @dragend="handleDragEnd"
        @drop.prevent="handleDrop(index)"
        @touchstart="handleTouchStart(index, $event)"
        @touchmove="handleTouchMove($event)"
        @touchend="handleTouchEnd"
        @touchcancel="handleTouchCancel"
      >
        <AppImage
          v-if="isImageFile(file)"
          :src="file.url"
          :alt="file.name || t('space.mediaGrid.spaceFile', '空间文件')"
          :blurhash="file.blurhash"
          class="size-full"
          fit="cover"
          rounded="none"
        />
        <div v-else class="flex size-full flex-col items-center justify-center p-4">
          <span class="text-muted mb-2 text-xs font-bold uppercase">{{
            getFileExt(file.name)
          }}</span>
          <span
            class="text-secondary line-clamp-2 text-center text-xs"
            :title="file.originalName || file.name || '-'"
            >{{ file.originalName || file.name }}</span
          >
        </div>

        <!-- 操作遮罩 -->
        <div
          class="absolute inset-0 flex items-center justify-center gap-2 bg-(--color-overlay-dim) opacity-100 transition-opacity lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100"
        >
          <AppButton
            :title="t('spaceManager.setCover')"
            :aria-label="t('spaceManager.setCover')"
            variant="white"
            size="sm"
            class="!h-9 !w-9 rounded-full bg-(--bg-card)/90 !px-0 backdrop-blur-sm [&_span]:contents"
            @click="$emit('setCover', file)"
          >
            <AppIcon name="photo" class="size-4" />
          </AppButton>
          <AppButton
            :title="t('spaceManager.remove')"
            :aria-label="t('spaceManager.remove')"
            variant="danger"
            size="sm"
            class="!h-9 !w-9 rounded-full !px-0 shadow-sm hover:opacity-90 [&_span]:contents"
            @click="$emit('remove', file.id)"
          >
            <AppIcon name="trash" class="size-4" />
          </AppButton>
        </div>

        <!-- 封面标记 -->
        <div
          v-if="coverFileId === file.id"
          class="bg-primary absolute top-2 left-2 rounded-full px-2 py-0.5 text-xs text-(--text-inverse) shadow-sm"
        >
          {{ t('spaceManager.cover') }}
        </div>
      </div>
    </div>

    <!-- 空状态 -->
    <div v-else class="text-secondary flex h-full flex-col items-center justify-center py-12">
      <AppIcon name="photo" class="mb-4 size-16 text-(--border-color)" />
      <p>{{ t('spaceManager.emptyMedia') }}</p>
      <AppButton variant="link" class="mt-4" @click="$emit('addFiles')">
        {{ t('spaceManager.addMediaHint') }}
      </AppButton>
    </div>
  </div>
</template>

<script setup>
import { ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useDragSort } from '@/composables/useDragSort';
import { isImage } from '@/utils/formatters';
import AppButton from '@/components/ui/AppButton.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  files: {
    type: Array,
    default: () => [],
  },
  coverFileId: {
    type: [String, null],
    default: null,
  },
  productImages: {
    type: Array,
    default: () => [],
  },
});

const emit = defineEmits(['setCover', 'remove', 'addFiles', 'reorder']);

const { t } = useI18n();

const localFiles = ref([...props.files]);

watch(
  () => props.files,
  (newFiles) => {
    localFiles.value = [...newFiles];
  }
);

const {
  getDragClass,
  handleDragStart,
  handleDragEnd,
  handleDragOver,
  handleDragLeave,
  handleDrop,
  handleTouchStart,
  handleTouchMove,
  handleTouchEnd,
  handleTouchCancel,
} = useDragSort(localFiles, {
  onReorder: (newItems) => {
    localFiles.value = newItems;
    emit('reorder', newItems);
  },
});

const isImageFile = (file) => isImage(file);
const getFileExt = (name) => {
  const safe = String(name || '');
  const parts = safe.split('.');
  return parts.length > 1 ? parts.pop().toUpperCase() : 'FILE';
};
</script>
