<template>
  <div class="space-y-6">
    <!-- Header -->
    <div>
      <h2 class="text-xl font-semibold text-(--text-main)">{{ t('salesSpaces.title') }}</h2>
      <p class="mt-1 text-sm text-(--text-secondary)">{{ t('salesSpaces.subtitle') }}</p>
    </div>

    <!-- Loading -->
    <div v-if="loading" class="grid grid-cols-1 gap-4 sm:grid-cols-2">
      <div v-for="i in 4" :key="i" class="h-48 animate-pulse rounded-2xl bg-(--bg-muted)"></div>
    </div>

    <!-- 加载失败：与空状态区分并提供重试 -->
    <div
      v-else-if="spacesError"
      class="flex flex-col items-center justify-center rounded-2xl border border-dashed border-(--border-color) bg-(--bg-muted) px-6 py-16 text-center"
    >
      <div
        class="mb-4 flex size-16 items-center justify-center rounded-2xl bg-(--bg-card) shadow-card"
      >
        <AppIcon name="exclamation-triangle" class="text-warning size-8" />
      </div>
      <h3 class="text-base font-semibold text-(--text-main)">
        {{ t('salesSpaces.loadFailed') }}
      </h3>
      <AppButton variant="secondary" size="sm" class="mt-4" :text="t('common.action.retry')" @click="loadSpaces" />
    </div>

    <!-- Empty State -->
    <div
      v-else-if="spaces.length === 0"
      class="flex flex-col items-center justify-center rounded-2xl border border-dashed border-(--border-color) bg-(--bg-muted) px-6 py-16 text-center"
    >
      <div
        class="mb-4 flex size-16 items-center justify-center rounded-2xl bg-(--bg-card) shadow-card"
      >
        <AppIcon name="photo" class="size-8 text-(--text-muted)" />
      </div>
      <h3 class="text-base font-semibold text-(--text-main)">{{ t('salesSpaces.empty') }}</h3>
      <p class="mt-1 text-sm text-(--text-secondary)">{{ t('salesSpaces.emptyDesc') }}</p>
    </div>

    <!-- Space Cards Grid -->
    <div v-else class="grid grid-cols-1 gap-4 sm:grid-cols-2">
      <!-- RouterLink 替代 <a>：原生跳转会让 SPA 状态全丢、Sales 认证/轮询
           重启、白屏一闪；两者解析到同一路由，仅差是否整页 reload -->
      <RouterLink
        v-for="space in spaces"
        :key="space.id"
        :to="getSpaceHref(space)"
        class="group overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card) shadow-card transition-all hover:-translate-y-[1px] hover:shadow-md active:translate-y-0"
      >
        <!-- Cover Image -->
        <div class="relative aspect-video overflow-hidden bg-(--bg-muted)">
          <AppImage
            v-if="getCoverUrl(space)"
            :src="getCoverUrl(space)"
            :alt="space.name"
            fit="cover"
            class="size-full transition-transform duration-300 group-hover:scale-105"
            rounded="none"
          />
          <div v-else class="flex size-full items-center justify-center">
            <AppIcon name="photo" class="size-12 text-(--text-muted) opacity-30" />
          </div>
          <!-- Template Badge -->
          <span
            class="absolute top-3 left-3 max-w-[75%] truncate rounded-full bg-(--color-overlay-dim) px-2.5 py-0.5 text-xs font-medium text-(--text-inverse) backdrop-blur-sm"
            :title="getTemplateLabel(space.template)"
          >
            {{ getTemplateLabel(space.template) }}
          </span>
        </div>

        <!-- Info -->
        <div class="p-4">
          <h3
            class="group-hover:text-primary truncate text-sm font-semibold text-(--text-main)"
            :title="space.name || '-'"
          >
            {{ space.name || '-' }}
          </h3>
          <p v-if="space.description" class="mt-1 line-clamp-2 text-xs text-(--text-secondary)">
            {{ space.description }}
          </p>
          <div class="mt-3 flex items-center justify-between">
            <span class="text-xs text-(--text-muted)">
              {{ t('salesSpaces.fileCount', { count: space.fileCount || 0 }) }}
            </span>
            <span
              class="text-primary flex items-center gap-1 text-xs font-medium opacity-0 transition-opacity group-hover:opacity-100"
            >
              {{ t('salesSpaces.viewSpace') }}
              <AppIcon name="arrow-top-right-on-square" class="size-3.5" />
            </span>
          </div>
        </div>
      </RouterLink>
    </div>
  </div>
</template>

<script setup>
import { ref, inject, computed, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { API } from '@/utils/constants';
import { normalizeSalesSpace } from '@/utils/sales-space';
import { formatReadableLabel } from '@/utils/event-display';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppImage from '@/components/ui/AppImage.vue';

const { t } = useI18n();
const { requestSales } = useRequestAdapters();
const salesContext = inject('salesContext');

const spaces = ref([]);
const loading = ref(true);
const currentToken = computed(
  () => salesContext?.accessToken?.value || window.location.pathname.split('/')[2] || ''
);
let spacesRequestId = 0;
const spacesError = ref(false);

const getTemplateLabel = (key) => {
  const labels = {
    gallery: t('spaceManager.templates.gallery'),
    product: t('spaceManager.templates.product'),
    portfolio: t('spaceManager.templates.portfolio'),
    document: t('spaceManager.templates.document'),
    collection: t('spaceManager.templates.collection'),
  };
  return labels[key] || formatReadableLabel(key);
};

const getCoverUrl = (space) => {
  return space.coverUrl || '';
};

const getSpaceHref = (space) => {
  return `/sales/${currentToken.value}/spaces/${space.id}`;
};

const loadSpaces = async () => {
  const requestId = ++spacesRequestId;
  spacesError.value = false;
  const token = currentToken.value;
  if (!token) {
    spaces.value = [];
    loading.value = false;
    return false;
  }

  loading.value = true;
  try {
    const res = await requestSales(API.SALES_SPACES(token), {
      token,
    });
    const data = await res.json();
    if (requestId !== spacesRequestId) return false;
    if (data.success) {
      spaces.value = Array.isArray(data.data) ? data.data.map(normalizeSalesSpace) : [];
      spacesError.value = false;
      return true;
    }
    spacesError.value = true;
  } catch (_err) {
    // 失败与空数据必须可区分：错误态提供重试，空态引导创建
    if (requestId !== spacesRequestId) return false;
    spacesError.value = true;
    spaces.value = [];
  } finally {
    if (requestId === spacesRequestId) {
      loading.value = false;
    }
  }
  return false;
};

watch(
  currentToken,
  () => {
    loadSpaces();
  },
  { immediate: true }
);
</script>
