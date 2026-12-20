<template>
  <div class="flex min-h-full flex-col">
    <Transition name="sales-panel-fade" mode="out-in">
      <!-- 结构化骨架屏 -->
      <div
        v-if="loading"
        key="loading"
        class="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8"
        aria-busy="true"
      >
        <div class="mb-6 space-y-3">
          <div class="sales-skeleton-shimmer h-7 w-48 rounded-md" />
          <div class="sales-skeleton-shimmer h-4 w-64 max-w-full rounded-md" />
        </div>
        <div class="grid grid-cols-2 gap-3.5 sm:gap-4 md:grid-cols-3 lg:grid-cols-4">
          <div
            v-for="i in 6"
            :key="i"
            class="sales-skeleton-shimmer aspect-[4/3] w-full rounded-xl"
          />
        </div>
      </div>

      <!-- 错误态 -->
      <div v-else-if="error" key="error" class="flex min-h-[50dvh] items-center justify-center px-4">
        <AsyncStatePanel
          state="error"
          :title="t('spacePublic.cannotLoad')"
          :description="error"
          @retry="loadSpaceDetail"
        />
      </div>

      <!-- 空间正文 -->
      <div v-else-if="space" :key="`space-${space.id}`" class="min-w-0 flex-1">
        <component
          :is="spaceComponent"
          :space="space"
          :get-subspace-href="getSubspaceHref"
          :download-fetcher="requestSales"
        />
      </div>

      <!-- 兜底空态 -->
      <div v-else key="empty" class="flex min-h-[50dvh] items-center justify-center px-4">
        <AsyncStatePanel
          state="empty"
          :title="t('salesSpaces.empty')"
          :description="t('salesSpaces.emptyDesc')"
        />
      </div>
    </Transition>
  </div>
</template>

<script setup>
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { API } from '@/utils/constants';
import { extractErrorMessage } from '@/utils/api-helpers';
import { isAbortError } from '@/utils/app-error';
import { normalizeSalesSpace } from '@/utils/sales-space';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';

const SpaceMasonry = defineAsyncComponent(() => import('@/components/space/SpaceMasonry.vue'));
const SpaceProductDetail = defineAsyncComponent(
  () => import('@/components/space/SpaceProductDetail.vue')
);
const SpaceCollection = defineAsyncComponent(
  () => import('@/components/space/SpaceCollection.vue')
);
const SpaceDocument = defineAsyncComponent(() => import('@/components/space/SpaceDocument.vue'));

const { t } = useI18n();
const { requestSales } = useRequestAdapters();
const route = useRoute();

const loading = ref(true);
const error = ref('');
const space = ref(null);
let detailRequestId = 0;
let detailAbortController = null;

const abortDetailRequest = () => {
  if (detailAbortController) {
    detailAbortController.abort();
    detailAbortController = null;
  }
};

const currentSpaceId = computed(() => String(route.params.id || ''));
const isActiveDetailRequest = (requestId, requestSpaceId) =>
  requestId === detailRequestId && currentSpaceId.value === requestSpaceId;

const spaceComponentKey = computed(() => {
  switch (space.value?.template) {
    case 'product':
      return 'product';
    case 'collection':
      return 'collection';
    case 'document':
      return 'document';
    default:
      return 'gallery';
  }
});

const spaceComponent = computed(() => {
  switch (spaceComponentKey.value) {
    case 'product':
      return SpaceProductDetail;
    case 'collection':
      return SpaceCollection;
    case 'document':
      return SpaceDocument;
    default:
      return SpaceMasonry;
  }
});

const getSubspaceHref = (subspace) => `/sales/spaces/${subspace.id}`;

const loadSpaceDetail = async () => {
  abortDetailRequest();
  const requestSpaceId = currentSpaceId.value;
  const requestId = ++detailRequestId;

  if (!requestSpaceId) {
    error.value = t('spacePublic.invalidLink');
    loading.value = false;
    space.value = null;
    return false;
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  detailAbortController = controller;
  loading.value = true;
  error.value = '';

  try {
    const response = await requestSales(
      API.SALES_SPACE_DETAIL(requestSpaceId),
      controller ? { signal: controller.signal } : undefined
    );
    const result = await response.json();
    if (!isActiveDetailRequest(requestId, requestSpaceId)) return false;

    if (result.success && result.data) {
      space.value = normalizeSalesSpace(result.data);
      return true;
    }

    space.value = null;
    error.value = result.error || result.message || t('spacePublic.loadFailed');
  } catch (err) {
    if (!isActiveDetailRequest(requestId, requestSpaceId) || isAbortError(err)) return false;
    space.value = null;
    error.value = extractErrorMessage(err, t('common.networkErrorRetry'));
  } finally {
    if (detailAbortController === controller) {
      detailAbortController = null;
    }
    if (isActiveDetailRequest(requestId, requestSpaceId)) {
      loading.value = false;
    }
  }

  return false;
};

watch(
  currentSpaceId,
  () => {
    void loadSpaceDetail();
  },
  { immediate: true }
);

onBeforeUnmount(abortDetailRequest);
</script>
