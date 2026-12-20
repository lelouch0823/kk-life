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
        <!-- 对客公开画册分享条（仅公开且具备 shareToken 的空间显示） -->
        <div
          v-if="publicShareUrl"
          data-testid="sales-space-share-bar"
          class="border-b border-(--border-subtle) bg-(--bg-card)/90 px-4 py-2.5 sm:px-6 lg:px-8"
        >
          <div class="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2">
            <div class="flex min-w-0 flex-wrap items-center gap-2 text-xs text-(--text-secondary)">
              <span
                class="inline-flex items-center gap-1 rounded-full border border-(--sales-gold-border) bg-(--sales-gold-soft) px-2.5 py-0.5 text-[11px] font-medium text-(--sales-gold-deep)"
              >
                <AppIcon name="sparkles" class="size-3.5" />
                {{ t('sales.spaces.publicShareReady', '对客公开画册') }}
              </span>
              <span
                v-if="space.hasPassword"
                data-testid="sales-space-password-badge"
                class="inline-flex items-center gap-1 rounded-full border border-(--border-color) bg-(--bg-muted) px-2 py-0.5 text-[11px] text-(--text-secondary)"
              >
                <AppIcon name="lock-closed" class="size-3" />
                {{ t('sales.spaces.passwordProtectedBadge', '口令保护') }}
              </span>
            </div>

            <AppButton
              variant="surface"
              size="sm"
              shape="pill"
              data-testid="sales-space-copy-share-link"
              class="sales-spring-press min-h-9 px-3.5 text-xs font-medium"
              @click="handleCopyPublicShareLink"
            >
              <template #icon-left>
                <AppIcon
                  :name="copiedShareLink ? 'check' : 'link'"
                  class="size-3.5"
                  :class="copiedShareLink ? 'sales-chip-check text-(--color-success-text)' : ''"
                />
              </template>
              {{
                copiedShareLink
                  ? t('sales.upstreamCodes.copied', '已复制')
                  : t('sales.spaces.copyShareLink', '复制客户分享链接')
              }}
            </AppButton>
          </div>
        </div>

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
import { useToast } from '@/composables/useToast';
import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { API } from '@/utils/constants';
import { copyTextToClipboard } from '@/utils/clipboard';
import { extractErrorMessage } from '@/utils/api-helpers';
import { isAbortError } from '@/utils/app-error';
import { buildPublicSpaceShareUrl, normalizeSalesSpace } from '@/utils/sales-space';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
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
const { addToast } = useToast();
const { requestSales } = useRequestAdapters();
const route = useRoute();

const loading = ref(true);
const error = ref('');
const space = ref(null);
const copiedShareLink = ref(false);
let detailRequestId = 0;
let detailAbortController = null;
let copyFeedbackTimer = null;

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

const publicShareUrl = computed(() => {
  if (!space.value?.isPublic || !space.value?.shareToken) return '';
  return buildPublicSpaceShareUrl(space.value.shareToken);
});

const handleCopyPublicShareLink = async () => {
  if (!publicShareUrl.value) return;
  const ok = await copyTextToClipboard(publicShareUrl.value);
  clearTimeout(copyFeedbackTimer);
  if (ok) {
    copiedShareLink.value = true;
    addToast({
      message: space.value?.hasPassword
        ? t('sales.spaces.shareLinkPasswordHint', '已复制公开分享链接（含访问口令保护）')
        : t('sales.spaces.shareLinkCopied', '已复制公开分享链接'),
      type: 'success',
    });
    copyFeedbackTimer = setTimeout(() => {
      copiedShareLink.value = false;
    }, 1800);
  } else {
    addToast({
      message: t('sales.upstreamCodes.copyFailed', '复制失败，请重试'),
      type: 'warning',
    });
  }
};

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
    copiedShareLink.value = false;
    clearTimeout(copyFeedbackTimer);
    void loadSpaceDetail();
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  detailRequestId += 1;
  clearTimeout(copyFeedbackTimer);
  abortDetailRequest();
});
</script>
