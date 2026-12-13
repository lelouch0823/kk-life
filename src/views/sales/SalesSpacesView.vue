<template>
  <div class="space-y-5">
    <!-- 轻量副标题与空间计数条 -->
    <div class="flex flex-wrap items-center justify-between gap-2">
      <p class="text-xs leading-relaxed text-(--text-secondary)">
        {{ t('salesSpaces.subtitle') }}
      </p>
      <span
        v-if="!loading && !spacesError && spaces.length > 0"
        class="sales-editorial-mono rounded-full border border-(--border-color) bg-(--bg-card) px-2.5 py-0.5 text-[11px] font-medium text-(--text-secondary)"
      >
        {{ t('sales.spaces.countSummary', { count: spaces.length }) }}
      </span>
    </div>

    <!-- 多空间模板胶囊筛选 -->
    <div
      v-if="showTemplateFilters"
      v-scroll-fade-x
      class="sales-editorial-scrollbar-none sales-tab-scroll sales-scroll-fade-x -mx-3 flex items-center gap-2 overflow-x-auto px-3 py-1 min-[360px]:-mx-4 min-[360px]:px-4 sm:mx-0 sm:px-0"
      role="group"
      :aria-label="t('salesSpaces.title')"
    >
      <SalesFilterChip
        v-for="tab in templateFilterTabs"
        :key="tab.value"
        :label="tab.label"
        :count="tab.count"
        :active="activeTemplate === tab.value"
        size="md"
        @click="activeTemplate = tab.value"
      />
    </div>

    <Transition name="sales-panel-fade" mode="out-in">
      <!-- 结构化匹配骨架屏 -->
      <div
        v-if="loading"
        key="loading"
        class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
        aria-busy="true"
      >
        <div
          v-for="i in 4"
          :key="i"
          class="overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card)"
          style="box-shadow: var(--shadow-card)"
        >
          <div class="sales-skeleton-shimmer aspect-square w-full sm:aspect-[4/3]" />
          <div class="space-y-2.5 p-4">
            <div class="sales-skeleton-shimmer h-4 w-2/3 rounded" />
            <div class="sales-skeleton-shimmer h-3 w-full rounded" />
            <div class="flex items-center justify-between pt-1">
              <div class="sales-skeleton-shimmer h-3 w-16 rounded" />
              <div class="sales-skeleton-shimmer h-3 w-20 rounded" />
            </div>
          </div>
        </div>
      </div>

      <!-- 加载失败 -->
      <div v-else-if="spacesError" key="error" class="py-6">
        <AsyncStatePanel
          state="error"
          :title="t('salesSpaces.loadFailed')"
          :description="spacesErrorMessage || t('common.networkErrorRetry')"
          @retry="loadSpaces"
        />
      </div>

      <!-- 空状态 -->
      <div v-else-if="spaces.length === 0" key="empty" class="py-6">
        <AsyncStatePanel
          state="empty"
          :title="t('salesSpaces.empty')"
          :description="t('salesSpaces.emptyDesc')"
        />
      </div>

      <!-- Space Cards Grid -->
      <div
        v-else
        :key="`grid-${activeTemplate}`"
        class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
      >
        <RouterLink
          v-for="(space, idx) in filteredSpaces"
          :key="space.id"
          :to="getSpaceHref(space)"
          class="sales-card-surface sales-stagger-item group block overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card) focus-visible:ring-2 focus-visible:ring-(--color-primary)/30 focus:outline-none"
          :style="{ '--sales-stagger-idx': Math.min(idx, 5) }"
          @click="handleSpaceNavigate($event, space)"
        >
          <div
            class="relative aspect-square overflow-hidden p-2 sm:aspect-[4/3]"
            style="background-color: var(--sales-photo-bg)"
          >
            <AppImage
              v-if="getCoverUrl(space)"
              :src="getCoverUrl(space)"
              :alt="space.name"
              fit="contain"
              class="size-full transition-transform duration-300 group-hover:scale-[1.03]"
              rounded="none"
            />
            <div v-else class="flex size-full items-center justify-center">
              <AppIcon name="photo" class="size-11 text-(--text-muted) opacity-35" />
            </div>
            <span
              class="absolute top-3 left-3 max-w-[75%] truncate rounded-full px-2.5 py-0.5 text-[11px] font-medium backdrop-blur-sm"
              style="
                background-color: var(--sales-media-badge-bg);
                color: var(--sales-media-badge-ink);
              "
              :title="getTemplateLabel(space.template)"
            >
              {{ getTemplateLabel(space.template) }}
            </span>
          </div>

          <div class="p-4">
            <h3
              class="sales-editorial-serif truncate text-base font-medium text-(--text-main)"
              :title="space.name || '-'"
            >
              {{ space.name || '-' }}
            </h3>
            <p
              v-if="space.description"
              class="mt-1 line-clamp-2 text-xs leading-relaxed text-(--text-secondary)"
            >
              {{ space.description }}
            </p>
            <div
              class="mt-3 flex items-center justify-between gap-2 border-t border-(--border-subtle) pt-2.5"
            >
              <span class="sales-editorial-mono text-xs text-(--text-muted)">
                {{ t('salesSpaces.fileCount', { count: space.fileCount || 0 }) }}
              </span>
              <span
                class="inline-flex items-center gap-1 text-xs font-medium transition-transform group-hover:translate-x-0.5"
                style="color: var(--sales-gold-deep)"
              >
                {{ t('salesSpaces.viewSpace') }}
                <AppIcon name="chevron-right" class="size-3.5" />
              </span>
            </div>
          </div>
        </RouterLink>
      </div>
    </Transition>
  </div>
</template>

<script setup>
import { ref, inject, computed, watch, onBeforeUnmount } from 'vue';
import { routerKey } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { navigateSalesWithMotion } from '@/composables/sales/useSalesTransition';
import { vScrollFadeX } from '@/composables/sales/useHorizontalScrollFade';
import { API } from '@/utils/constants';
import { extractErrorMessage } from '@/utils/api-helpers';
import { isAbortError } from '@/utils/app-error';
import { normalizeSalesSpace } from '@/utils/sales-space';
import { formatReadableLabel } from '@/utils/event-display';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import SalesFilterChip from '@/design-system/composed/sales/SalesFilterChip.vue';

const { t } = useI18n();
const { requestSales } = useRequestAdapters();
const router = inject(routerKey, null);
const salesContext = inject('salesContext', {});

const spaces = ref([]);
const loading = ref(true);
const activeTemplate = ref('');
const currentSessionScope = computed(() => salesContext?.salesperson?.value?.id || 'active');
let spacesRequestId = 0;
let spacesAbortController = null;
const spacesError = ref(false);
const spacesErrorMessage = ref('');

const abortSpacesRequest = () => {
  if (spacesAbortController) {
    spacesAbortController.abort();
    spacesAbortController = null;
  }
};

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

const templateCounts = computed(() => {
  const map = new Map();
  for (const item of spaces.value) {
    const key = String(item?.template || 'gallery');
    map.set(key, (map.get(key) || 0) + 1);
  }
  return map;
});

const showTemplateFilters = computed(
  () => !loading.value && !spacesError.value && spaces.value.length > 4 && templateCounts.value.size > 1
);

const templateFilterTabs = computed(() => {
  const tabs = [
    {
      value: '',
      label: t('sales.spaces.allTemplates', '全部空间'),
      count: spaces.value.length,
    },
  ];
  for (const [key, count] of templateCounts.value.entries()) {
    tabs.push({
      value: key,
      label: getTemplateLabel(key),
      count,
    });
  }
  return tabs;
});

const filteredSpaces = computed(() => {
  if (!activeTemplate.value) return spaces.value;
  return spaces.value.filter(
    (space) => String(space?.template || 'gallery') === activeTemplate.value
  );
});

const getCoverUrl = (space) => space.coverUrl || '';
const getSpaceHref = (space) => `/sales/spaces/${space.id}`;

const handleSpaceNavigate = (event, space) => {
  if (
    !router ||
    typeof router.push !== 'function' ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }
  event.preventDefault();
  navigateSalesWithMotion(router, getSpaceHref(space), 'forward');
};

const loadSpaces = async () => {
  abortSpacesRequest();
  const requestId = ++spacesRequestId;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  spacesAbortController = controller;
  spacesError.value = false;
  spacesErrorMessage.value = '';
  loading.value = true;

  try {
    const res = await requestSales(
      API.SALES_SPACES,
      controller ? { signal: controller.signal } : undefined
    );
    const data = await res.json();
    if (requestId !== spacesRequestId) return false;
    if (data.success) {
      spaces.value = Array.isArray(data.data) ? data.data.map(normalizeSalesSpace) : [];
      activeTemplate.value = '';
      spacesError.value = false;
      return true;
    }
    spaces.value = [];
    spacesError.value = true;
    spacesErrorMessage.value = data.error || data.message || t('salesSpaces.loadFailed');
  } catch (err) {
    if (requestId !== spacesRequestId || isAbortError(err)) return false;
    spacesError.value = true;
    spacesErrorMessage.value = extractErrorMessage(err, t('common.networkErrorRetry'));
    spaces.value = [];
  } finally {
    if (spacesAbortController === controller) {
      spacesAbortController = null;
    }
    if (requestId === spacesRequestId) {
      loading.value = false;
    }
  }
  return false;
};

watch(
  currentSessionScope,
  () => {
    void loadSpaces();
  },
  { immediate: true }
);

onBeforeUnmount(abortSpacesRequest);
</script>
