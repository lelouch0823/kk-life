<template>
  <!-- 统一走基础 Modal：动态 z-index（此前写死 z-50，从 ProductCreateModal
       打开时被父弹窗 z>=100 的动态栈完全遮挡）、Esc 栈顶语义、焦点陷阱、
       焦点归还与 body 滚动锁全部由 Modal 统一提供 -->
  <Modal
    :model-value="modelValue"
    size="6xl"
    :labelled-by="titleId"
    body-class="!p-0 !overflow-hidden"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <template #header>
      <div>
        <h3 :id="titleId" class="text-xl font-bold tracking-tight text-(--text-main)">
          {{ t('product.create.variants.image_upload', 'Product Variant Image Upload') }}
        </h3>
        <p class="mt-1 text-sm text-(--text-secondary)">
          {{ t('product.create.variants.image_manage', 'Manage and organize visual assets for each SKU') }}
        </p>
      </div>
    </template>

          <!-- Main Content Area（移动端上下布局，桌面端侧栏布局） -->
          <div class="flex h-[70dvh] min-h-0 flex-col overflow-hidden md:flex-row">
            <!-- Sidebar -->
            <aside class="max-h-44 shrink-0 overflow-y-auto border-b border-(--border-color) bg-(--bg-muted)/30 md:max-h-none md:w-72 md:border-r md:border-b-0">
              <div class="p-4">
                <h2
                  class="mb-4 px-2 text-xs font-semibold tracking-wider text-(--text-secondary) uppercase"
                >
                  {{ t('product.create.variants.select', 'Select Variant') }}
                </h2>
                <nav class="space-y-1">
                  <AppCard
                    v-for="(variant, index) in variants"
                    :key="getVariantKey(variant, index)"
                    clickable
                    :selected="selectedVariantKey === getVariantKey(variant, index)"
                    padding="px-3 py-2.5"
                    class="group flex w-full items-center justify-between rounded-lg text-(--text-secondary) hover:text-(--text-main)"
                    @click="selectedVariantKey = getVariantKey(variant, index)"
                  >
                    <div class="flex items-center gap-3 overflow-hidden pr-2">
                      <div
                        class="flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors"
                        :class="
                          selectedVariantKey === getVariantKey(variant, index)
                            ? 'border-primary bg-primary'
                            : 'border-(--text-muted) group-hover:border-(--text-secondary)'
                        "
                      >
                        <div
                          v-show="selectedVariantKey === getVariantKey(variant, index)"
                          class="size-1.5 rounded-full bg-(--text-inverse)"
                        ></div>
                      </div>
                      <span
                        class="truncate text-sm"
                        :class="
                          selectedVariantKey === getVariantKey(variant, index)
                            ? 'font-semibold'
                            : 'font-medium'
                        "
                      >
                        {{ formatVariant(variant.options_values) || variant.sku || variant.id }}
                      </span>
                    </div>
                    <span
                      class="rounded-full px-1.5 py-0.5 text-xs font-bold"
                      :class="
                        getImageCountByKey(getVariantKey(variant, index)) > 0
                          ? selectedVariantKey === getVariantKey(variant, index)
                            ? 'bg-primary text-(--text-inverse)'
                            : 'bg-(--color-primary-bg) text-primary'
                          : 'bg-(--bg-muted) text-(--text-secondary)'
                      "
                    >
                      {{ getImageCountByKey(getVariantKey(variant, index)) }}
                    </span>
                  </AppCard>
                </nav>
              </div>
            </aside>

            <!-- Main Content: Image Grid（弹窗内避免嵌套 <main>） -->
            <section class="flex flex-1 flex-col overflow-y-auto bg-(--bg-card)">
              <!-- Action Bar -->
              <div
                class="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-4 border-b border-(--border-color) bg-(--bg-card) p-6"
              >
                <div v-if="selectedVariantKey">
                  <h3 class="text-lg font-bold text-(--text-main)">
                    {{ getSelectedVariantName() }}
                  </h3>
                  <p class="text-xs text-(--text-secondary)">
                    {{ getImageCountByKey(selectedVariantKey) }} {{ t('common.images_count') }}
                  </p>
                </div>
              </div>

              <div class="p-6">
                <ImageUploader
                  v-if="selectedVariantKey"
                  v-model="variantImagesForUploader"
                  :upload-endpoint="API.MANAGE_UPLOAD"
                  :check-hash-endpoint="API.CHECK_HASH"
                  :max-files="10"
                  context="variant"
                  :deferred="false"
                  grid-class="grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5"
                  class="border-0! bg-transparent! p-0!"
                />
              </div>
            </section>
          </div>

    <template #footer>
      <div class="flex w-full flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2 text-(--text-secondary)">
          <AppIcon name="information-circle" class="size-5 shrink-0" />
          <span class="text-xs">{{
            t('product.variants.image.draft_save_hint', '点击「保存更改」后将应用到商品表单草稿，取消则放弃本次修改。')
          }}</span>
        </div>
        <div class="flex gap-3">
          <AppButton variant="ghost" data-testid="variant-image-cancel" @click="handleCancel">
            {{ t('common.cancel', 'Cancel') }}
          </AppButton>
          <AppButton
            class="shadow-primary/20 px-8 shadow-lg"
            data-testid="variant-image-save"
            @click="handleSave"
          >
            {{ t('common.saveChanges', 'Save Changes') }}
          </AppButton>
        </div>
      </div>
    </template>
  </Modal>
</template>

<script setup>
import { computed, ref, watch, useId } from 'vue';
import { useI18n } from '@/composables/useI18n';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppCard from '@/components/ui/AppCard.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import ImageUploader from '@/components/common/ImageUploader.vue';
import { API } from '@/utils/constants';

const { t } = useI18n();
const titleId = useId();

const props = defineProps({
  modelValue: Boolean,
  variants: {
    type: Array,
    default: () => [],
  },
});

const emit = defineEmits(['update:modelValue', 'update-images']);

const selectedVariantKey = ref(null);
const localImages = ref({});
const dirtyVariantKeys = ref(new Set());

const getVariantKey = (variant, index = 0) =>
  String(variant?.id || variant?._clientKey || `variant_tmp_${index}`);

const syncDraftFromProps = () => {
  const variants = Array.isArray(props.variants) ? props.variants : [];
  const next = {};
  variants.forEach((variant, index) => {
    const variantKey = getVariantKey(variant, index);
    next[variantKey] = (variant.images || []).map((image) =>
      typeof image === 'string'
        ? { image_id: image, id: image, is_primary: 0, sort_order: 0 }
        : { ...image }
    );
  });
  localImages.value = next;
  dirtyVariantKeys.value = new Set();

  if (!variants.some((v, index) => getVariantKey(v, index) === selectedVariantKey.value)) {
    selectedVariantKey.value = variants.length > 0 ? getVariantKey(variants[0], 0) : null;
  }
};

watch(
  [() => props.modelValue, () => props.variants],
  ([isOpen]) => {
    if (isOpen) {
      syncDraftFromProps();
    }
  },
  { immediate: true, deep: true }
);

const handleCancel = () => {
  dirtyVariantKeys.value = new Set();
  emit('update:modelValue', false);
};

const handleSave = () => {
  const variants = Array.isArray(props.variants) ? props.variants : [];
  for (const key of dirtyVariantKeys.value) {
    const matchedVariant = variants.find(
      (variant, index) => getVariantKey(variant, index) === key
    );
    emit('update-images', {
      variantId: matchedVariant?.id || null,
      variantKey: key,
      images: localImages.value[key] || [],
    });
  }
  dirtyVariantKeys.value = new Set();
  emit('update:modelValue', false);
};

const formatVariant = (optionsValues) => {
  if (!optionsValues) return '';
  return Object.values(optionsValues).join(' / ');
};

const getSelectedVariantName = () => {
  if (!selectedVariantKey.value) return '';
  const variant = props.variants.find(
    (v, index) => getVariantKey(v, index) === selectedVariantKey.value
  );
  if (!variant) return '';
  return formatVariant(variant.options_values) || variant.sku || variant.id;
};

const getImageCountByKey = (key) => {
  return localImages.value[key]?.length || 0;
};

// Map between DB format and ImageUploader format
const variantImagesForUploader = computed({
  get: () => {
    if (!selectedVariantKey.value) return [];
    const images = localImages.value[selectedVariantKey.value] || [];

    // 使用 ES2023 非变异 toSorted() 排主图在首位
    const sortedImages = images.toSorted((a, b) => {
      if (Number(a.is_primary) === 1) return -1;
      if (Number(b.is_primary) === 1) return 1;
      return (a.sort_order || 0) - (b.sort_order || 0);
    });

    return sortedImages.map((img) => {
      const id = img.image_id || img.id;
      return {
        id,
        url: id ? `/file/${id}` : '',
      };
    });
  },
  set: (newFiles) => {
    if (!selectedVariantKey.value) return;

    // 仅更新本地草稿，待用户点击「保存更改」再回写父表单（保证取消可完整回滚）
    const updatedImages = (Array.isArray(newFiles) ? newFiles : []).map((file, index) => ({
      image_id: file.id,
      id: file.id,
      is_primary: index === 0 ? 1 : 0,
      sort_order: index,
    }));

    localImages.value = {
      ...localImages.value,
      [selectedVariantKey.value]: updatedImages,
    };
    const nextDirty = new Set(dirtyVariantKeys.value);
    nextDirty.add(selectedVariantKey.value);
    dirtyVariantKeys.value = nextDirty;
  },
});
</script>
