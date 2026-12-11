<template>
  <div class="flex min-h-screen flex-col bg-(--bg-page) font-sans text-(--text-main) antialiased">
    <!-- 加载状态 -->
    <div v-if="loading" class="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      <div class="mb-8 flex items-end justify-between">
        <div class="space-y-4">
          <Skeleton width="16rem" height="8" />
          <Skeleton width="24rem" />
        </div>
        <Skeleton container-class="h-10 w-32 rounded-lg" />
      </div>
      <div class="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
        <Skeleton v-for="i in 8" :key="i" container-class="aspect-square w-full rounded-xl" />
      </div>
    </div>

    <!-- Turnstile 验证 -->
    <SpaceTurnstile
      v-else-if="requiresTurnstile && !turnstileVerified"
      :site-key="turnstileSiteKey"
      :on-verified="handleTurnstileVerified"
    />

    <!-- 密码验证 -->
    <SpacePassword
      v-else-if="requiresPassword"
      :error="passwordError"
      :loading="verifying"
      :on-submit="submitPassword"
    />

    <!-- 错误状态 -->
    <div v-else-if="error" class="flex min-h-[70vh] items-center justify-center px-4">
      <EmptyState icon="search" :title="t('spacePublic.cannotLoad')" :description="error" />
    </div>

    <!-- 空间内容 -->
    <template v-else-if="space">
      <!-- 根据模版渲染不同组件 -->
      <component :is="spaceComponent" :space="space" />

      <!-- Footer -->
      <footer
        class="mt-auto border-t border-(--border-subtle) bg-(--bg-card) py-6 text-center text-xs text-(--text-muted)"
      >
        <a
          href="/"
          class="inline-flex items-center gap-1.5 transition-colors hover:text-(--text-secondary)"
        >
          <BrandLogo variant="mark" size="xs" />
          <span>{{ t('gallery.poweredBy') }}</span>
        </a>
      </footer>
    </template>
  </div>
</template>

<script setup>
import { ref, onMounted, computed, defineAsyncComponent, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import SpacePassword from '@/components/space/SpacePassword.vue';
import SpaceTurnstile from '@/components/space/SpaceTurnstile.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import BrandLogo from '@/components/ui/BrandLogo.vue';
import { API, APP_NAME } from '@/utils/constants';
import { request } from '@/utils/http-core';
import { isAppError } from '@/utils/app-error';

// 懒加载不同模版组件
const SpaceMasonry = defineAsyncComponent(() => import('@/components/space/SpaceMasonry.vue'));
const SpaceProductDetail = defineAsyncComponent(
  () => import('@/components/space/SpaceProductDetail.vue')
);
const SpaceCollection = defineAsyncComponent(
  () => import('@/components/space/SpaceCollection.vue')
);
// Document, Portfolio 等暂复用 Masonry 或开发简易版
const SpaceDocument = defineAsyncComponent(() => import('@/components/space/SpaceDocument.vue'));

const { t } = useI18n();
const route = useRoute();

const loading = ref(true);
const verifying = ref(false);
const error = ref('');
const space = ref(null);
const requiresPassword = ref(false);
const passwordError = ref('');
const requiresTurnstile = ref(false);
const turnstileVerified = ref(false);
const turnstileSiteKey = ref(''); // 从 API 获取
let spaceLoadRequestId = 0;
let passwordSubmitRequestId = 0;

// 从路由获取 Token
const token = computed(() => route.params.token);
const isSpaceLoadActive = (requestId, requestToken) =>
  requestId === spaceLoadRequestId && token.value === requestToken;
const isPasswordSubmitActive = (requestId, requestToken) =>
  requestId === passwordSubmitRequestId && token.value === requestToken;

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
      return SpaceMasonry; // Gallery & others
  }
});

// 加载空间
const loadSpace = async () => {
  const requestToken = token.value;
  const requestId = ++spaceLoadRequestId;

  if (!requestToken) {
    error.value = t('spacePublic.invalidLink');
    loading.value = false;
    return;
  }

  try {
    const response = await request(API.PUBLIC_SPACE(requestToken));
    const result = await response.json();
    if (!isSpaceLoadActive(requestId, requestToken)) return;

    const needsPassword = Boolean(result?.data?.requiresPassword || result?.requiresPassword);

    if (result.success && !needsPassword) {
      space.value = result.data;
      document.title = `${result.data.name} | ${APP_NAME}`;
      requiresPassword.value = false;
    } else if (needsPassword) {
      space.value = null;
      requiresPassword.value = true;
    } else {
      error.value = result.error || result.message || t('spacePublic.loadFailed');
    }
  } catch (err) {
    if (!isSpaceLoadActive(requestId, requestToken)) return;
    if (isAppError(err)) {
      const needsPassword = Boolean(err.data?.data?.requiresPassword || err.data?.requiresPassword);
      if (needsPassword) {
        space.value = null;
        requiresPassword.value = true;
      } else if (err.status > 0) {
        error.value = err.data?.error || err.data?.message || err.message || t('spacePublic.loadFailed');
      } else {
        error.value = t('common.networkErrorRetry');
      }
    } else {
      error.value = t('common.networkErrorRetry');
    }
  } finally {
    if (isSpaceLoadActive(requestId, requestToken)) {
      loading.value = false;
    }
  }
};

const submitPassword = async (pwd) => {
  if (!pwd) return;
  const requestToken = token.value;
  const requestId = ++passwordSubmitRequestId;
  passwordError.value = '';
  // 只置 verifying（驱动密码表单内的行内 loading）；不能置 loading——
  // 模板首个分支 v-if="loading" 是整页骨架屏，密码输错时会出现
  // "表单 → 整页骨架闪一下 → 回到表单"的错乱过渡
  verifying.value = true;

  try {
    // 使用 POST 安全传递密码，后端直接返回完整数据
    const response = await request(API.PUBLIC_SPACE(requestToken), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pwd }),
    });
    const result = await response.json();
    if (!isPasswordSubmitActive(requestId, requestToken)) return;

    if (result.success && result.data) {
      // 密码验证成功，后端直接返回了完整数据
      space.value = result.data;
      document.title = `${result.data.name} | ${APP_NAME}`;
      requiresPassword.value = false;
      passwordError.value = '';
    } else {
      passwordError.value = result.error || result.message || t('gallery.passwordError');
    }
  } catch (err) {
    if (!isPasswordSubmitActive(requestId, requestToken)) return;
    if (isAppError(err) && err.status > 0) {
      passwordError.value = err.data?.error || err.data?.message || err.message || t('gallery.passwordError');
    } else {
      passwordError.value = t('common.networkErrorRetry');
    }
  } finally {
    if (isPasswordSubmitActive(requestId, requestToken)) {
      verifying.value = false;
    }
  }
};

// Turnstile 验证回调
const handleTurnstileVerified = async (token) => {
  // 后端验证 token
  const response = await request(API.TURNSTILE_VERIFY, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  const result = await response.json();

  if (!result.success) {
    throw new Error(result.error || result.message || t('spacePublic.verifyFailed'));
  }

  turnstileVerified.value = true;
  // 验证通过后加载空间
  loading.value = true;
  await loadSpace();
};

// 监听 Token 变化 (处理 SPA 同组件跳转)
watch(token, () => {
  passwordSubmitRequestId += 1;
  loading.value = true;
  space.value = null;
  error.value = '';
  requiresPassword.value = false;
  passwordError.value = '';
  verifying.value = false;

  if (requiresTurnstile.value && !turnstileVerified.value) {
    loading.value = false;
    return;
  }

  loadSpace();
});

// 初始化
onMounted(async () => {
  try {
    // 从 API 获取 Turnstile 配置
    const configRes = await request(API.TURNSTILE_VERIFY);
    const config = await configRes.json();

    if (config.success && config.data?.enabled) {
      requiresTurnstile.value = true;
      turnstileSiteKey.value = config.data.siteKey;
      loading.value = false; // 让 Turnstile 组件显示
    } else {
      // Turnstile 未配置，直接加载空间
      await loadSpace();
    }
  } catch {
    // 配置获取失败，直接加载空间
    await loadSpace();
  }
});
</script>
