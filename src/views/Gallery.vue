<template>
  <div class="min-h-dvh bg-(--bg-page) font-sans text-(--text-main) antialiased">
    <!-- 加载状态 -->
    <div v-if="loading" class="flex min-h-[70dvh] items-center justify-center">
      <div class="text-center">
        <div
          class="mx-auto mb-4 flex size-10 items-center justify-center rounded-xl bg-(--color-primary-bg)"
        >
          <AppIcon name="photo" class="text-primary size-5 animate-pulse" />
        </div>
        <p class="text-sm text-(--text-muted)">{{ t('gallery.loading') }}</p>
      </div>
    </div>

    <!-- 密码验证 -->
    <PasswordGate
      v-else-if="requiresPassword"
      :title="t('gallery.passwordRequired')"
      :subtitle="t('gallery.passwordProtected')"
      :placeholder="t('gallery.enterPassword')"
      :button-text="t('gallery.confirm')"
      :loading="verifying"
      :error="passwordError"
      @submit="submitPassword"
    />

    <!-- 错误状态 -->
    <div v-else-if="error" class="flex min-h-[70dvh] items-center justify-center px-4">
      <EmptyState tone="danger" :title="t('gallery.cannotLoad')" :description="error">
        <template #action>
          <AppButton variant="primary" :text="t('common.retry', '重试')" @click="retryLoad" />
        </template>
      </EmptyState>
    </div>

    <!-- 相册内容 -->
    <template v-else-if="album">
      <PublicViewerShell
        :title="album.name"
        :description="t('gallery.files', { count: album.fileCount })"
      >
        <template #actions>
          <AppButton variant="secondary" size="sm" :text="t('gallery.share')" @click="shareAlbum">
            <template #icon-left>
              <AppIcon name="share" class="size-4" />
            </template>
          </AppButton>
        </template>

        <!-- Description（外层 PublicViewerShell 已提供 max-w-7xl 容器与唯一 <main>） -->
        <div v-if="album.description" class="pb-6">
          <p
            class="rounded-2xl border border-(--border-color) bg-(--bg-muted) p-4 text-sm text-(--text-secondary)"
          >
            {{ album.description }}
          </p>
        </div>

        <!-- Subfolders（后端公开相册接口返回的子目录导航） -->
        <section
          v-if="album.subfolders && album.subfolders.length > 0"
          class="pb-6"
        >
          <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
            <RouterLink
              v-for="sub in album.subfolders"
              :key="sub.id || sub.shareToken"
              :to="`/gallery/${sub.shareToken}`"
              class="group flex items-center gap-2.5 rounded-xl border border-(--border-color) bg-(--bg-card) px-3.5 py-3 transition-[border-color,box-shadow] hover:border-(--border-hover) hover:shadow-sm"
            >
              <AppIcon name="folder-solid" class="text-warning size-5 shrink-0" />
              <span class="group-hover:text-primary truncate text-sm font-medium text-(--text-main)">
                {{ sub.name }}
              </span>
            </RouterLink>
          </div>
        </section>

        <!-- File Grid -->
        <section class="pb-16">
          <div
            v-if="album.files.length > 0"
            class="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6"
          >
            <div
              v-for="(file, index) in album.files"
              :key="file.id"
              role="button"
              tabindex="0"
              class="group relative aspect-square cursor-pointer overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-muted) shadow-sm transition-colors hover:border-(--border-hover) hover:shadow-md focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
              @click="openFile(file, index)"
              @keydown.enter.prevent="openFile(file, index)"
              @keydown.space.prevent="openFile(file, index)"
            >
              <!-- 图片 -->
              <AppImage
                v-if="file.type === 'image'"
                :src="file.thumbnailUrl || file.url"
                :alt="file.name"
                class="ease-out-expo size-full transition-transform duration-300 [@media(hover:hover)]:group-hover:scale-105 motion-reduce:transition-none"
                rounded="none"
              />

              <!-- PDF -->
              <div
                v-else-if="file.type === 'pdf'"
                class="flex size-full flex-col items-center justify-center bg-(--bg-muted) text-(--text-secondary)"
              >
                <AppIcon name="document-text" class="text-danger mb-2 size-12" />
                <span
                  class="rounded border border-(--border-color) bg-(--bg-card) px-2 py-1 text-xs font-medium shadow-sm"
                  >PDF</span
                >
              </div>

              <!-- 其他文件 -->
              <div
                v-else
                class="flex size-full flex-col items-center justify-center bg-(--bg-muted) text-(--text-secondary)"
              >
                <AppIcon name="document" class="mb-2 size-12 text-(--text-muted)" />
                <span
                  class="rounded border border-(--border-color) bg-(--bg-card) px-2 py-1 text-xs font-medium uppercase shadow-sm"
                  >{{ getExtLabel(file.name) }}</span
                >
              </div>

              <!-- Hover & Focus Overlay（使用恒定 --color-overlay-ink，暗黑模式可读） -->
              <div
                class="absolute inset-0 flex items-end p-3 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-within:opacity-100"
                style="background: linear-gradient(to top, var(--color-overlay-dim), transparent)"
              >
                <span class="w-full truncate text-xs font-medium text-(--color-overlay-ink)">{{
                  file.name
                }}</span>
              </div>
            </div>
          </div>

          <!-- Empty State -->
          <EmptyState
            v-else-if="!album.subfolders || album.subfolders.length === 0"
            icon="image"
            :title="t('gallery.noFiles')"
            :description="t('gallery.noFilesDesc')"
          />
        </section>

        <!-- Footer -->
        <footer
          class="border-t border-(--border-subtle) bg-(--bg-card) py-6 text-center text-xs text-(--text-muted)"
        >
          <a
            href="/"
            class="inline-flex items-center gap-1.5 transition-colors hover:text-(--text-secondary)"
          >
            <BrandLogo variant="mark" size="xs" />
            <span>{{ t('gallery.poweredBy') }}</span>
          </a>
        </footer>
      </PublicViewerShell>
    </template>

    <!-- Lightbox 组件（透传 :files 与 @jump 补全底部胶片条导航） -->
    <Lightbox
      :visible="lightbox.visible"
      :current-file="lightbox.file"
      :current-index="lightbox.index"
      :total="album?.files?.length || 0"
      :files="album?.files || []"
      @close="closeLightbox"
      @prev="prevFile"
      @next="nextFile"
      @jump="jumpFile"
    />
  </div>
</template>

<script setup>
import { ref, onMounted, onBeforeUnmount, computed, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useClipboard } from '@/composables/useClipboard';
import Lightbox from '@/components/ui/Lightbox.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import PasswordGate from '@/components/common/PasswordGate.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppButton from '@/components/ui/AppButton.vue';
import BrandLogo from '@/components/ui/BrandLogo.vue';
import PublicViewerShell from '@/design-system/patterns/PublicViewerShell.vue';
import { API, APP_NAME } from '@/utils/constants';
import { isImage } from '@/utils/formatters';
import { request } from '@/utils/http-core';
import { isAppError } from '@/utils/app-error';

const { t } = useI18n();
const { copy } = useClipboard();
const route = useRoute();

const loading = ref(true);
const verifying = ref(false);
const error = ref('');
const album = ref(null);
const requiresPassword = ref(false);
const passwordError = ref('');
const lightbox = ref({ visible: false, file: null, index: 0 });

let loadRequestId = 0;
let passwordRequestId = 0;
let loadController = null;
let passwordController = null;

const abortLoad = () => {
  if (loadController) {
    loadController.abort();
    loadController = null;
  }
};

const abortPassword = () => {
  if (passwordController) {
    passwordController.abort();
    passwordController = null;
  }
};

const token = computed(() => route.params.token);
const isLoadActive = (reqId, reqToken) => reqId === loadRequestId && token.value === reqToken;
const isPasswordActive = (reqId, reqToken) =>
  reqId === passwordRequestId && token.value === reqToken;

const getExtLabel = (name) => {
  const safeName = String(name || '');
  const parts = safeName.split('.');
  return parts.length > 1 ? parts.pop().toUpperCase() : 'FILE';
};

const normalizeAlbumData = (data = {}) => {
  const files = Array.isArray(data.files)
    ? data.files.map((f) => {
        const safeName = String(f?.name || '');
        const ext = safeName.includes('.') ? safeName.split('.').pop().toLowerCase() : '';
        return {
          ...f,
          name: safeName,
          type: isImage(f) ? 'image' : ext === 'pdf' ? 'pdf' : 'other',
          thumbnailUrl: f.url,
        };
      })
    : [];

  const subfolders = Array.isArray(data.subfolders)
    ? data.subfolders.filter((sub) => sub?.shareToken)
    : [];

  return { ...data, files, subfolders };
};

const loadAlbum = async () => {
  const requestToken = token.value;
  const requestId = ++loadRequestId;
  abortLoad();

  if (!requestToken) {
    error.value = t('gallery.invalidLink');
    loading.value = false;
    return;
  }

  error.value = '';
  const controller = new AbortController();
  loadController = controller;

  try {
    const response = await request(API.PUBLIC_GALLERY(requestToken), {
      signal: controller.signal,
    });
    const result = await response.json();
    if (!isLoadActive(requestId, requestToken)) return;

    const needsPassword = Boolean(result?.data?.requiresPassword || result?.requiresPassword);

    if (result.success && !needsPassword) {
      album.value = normalizeAlbumData(result.data);
      document.title = `${result.data.name} | ${APP_NAME}`;
      requiresPassword.value = false;
      error.value = '';
    } else if (needsPassword) {
      album.value = null;
      requiresPassword.value = true;
      error.value = '';
    } else {
      error.value = result.error || result.message || t('gallery.loadFailed');
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return;
    if (!isLoadActive(requestId, requestToken)) return;
    if (isAppError(err)) {
      const needsPassword = Boolean(err.data?.data?.requiresPassword || err.data?.requiresPassword);
      if (needsPassword) {
        album.value = null;
        requiresPassword.value = true;
        error.value = '';
      } else if (err.status > 0) {
        error.value =
          err.data?.error || err.data?.message || err.message || t('gallery.loadFailed');
      } else {
        error.value = t('gallery.networkError');
      }
    } else {
      error.value = t('gallery.networkError');
    }
  } finally {
    if (loadController === controller) {
      loadController = null;
    }
    if (isLoadActive(requestId, requestToken)) {
      loading.value = false;
      verifying.value = false;
    }
  }
};

const retryLoad = () => {
  loading.value = true;
  error.value = '';
  loadAlbum();
};

const submitPassword = async (pwd) => {
  if (verifying.value) return;
  if (!pwd) {
    passwordError.value = t('gallery.enterPasswordFirst');
    return;
  }
  const requestToken = token.value;
  const requestId = ++passwordRequestId;
  abortPassword();
  passwordError.value = '';
  verifying.value = true;
  const controller = new AbortController();
  passwordController = controller;

  try {
    const response = await request(API.PUBLIC_GALLERY(requestToken), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pwd }),
      signal: controller.signal,
    });
    const result = await response.json();
    if (!isPasswordActive(requestId, requestToken)) return;

    if (result.success && result.data) {
      album.value = normalizeAlbumData(result.data);
      document.title = `${result.data.name} | ${APP_NAME}`;
      requiresPassword.value = false;
      passwordError.value = '';
      error.value = '';
    } else {
      requiresPassword.value = true;
      passwordError.value = result.error || result.message || t('gallery.passwordError');
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return;
    if (!isPasswordActive(requestId, requestToken)) return;
    if (isAppError(err) && err.status > 0) {
      requiresPassword.value = true;
      passwordError.value =
        err.data?.error || err.data?.message || err.message || t('gallery.passwordError');
    } else {
      passwordError.value = t('gallery.networkError');
    }
  } finally {
    if (passwordController === controller) {
      passwordController = null;
    }
    if (isPasswordActive(requestId, requestToken)) {
      verifying.value = false;
    }
  }
};

const openFile = (file, index) => {
  lightbox.value = { visible: true, file, index };
};

const closeLightbox = () => {
  lightbox.value = { visible: false, file: null, index: 0 };
};

const prevFile = () => {
  if (lightbox.value.index > 0 && album.value?.files) {
    const nextIdx = lightbox.value.index - 1;
    lightbox.value = { visible: true, file: album.value.files[nextIdx], index: nextIdx };
  }
};

const nextFile = () => {
  if (album.value?.files && lightbox.value.index < album.value.files.length - 1) {
    const nextIdx = lightbox.value.index + 1;
    lightbox.value = { visible: true, file: album.value.files[nextIdx], index: nextIdx };
  }
};

const jumpFile = (idx) => {
  if (album.value?.files && idx >= 0 && idx < album.value.files.length) {
    lightbox.value = { visible: true, file: album.value.files[idx], index: idx };
  }
};

const shareAlbum = async () => {
  await copy(window.location.href, {
    successMessage: t('gallery.linkCopied'),
    errorMessage: t('gallery.copyFailed'),
  });
};

watch(token, () => {
  passwordRequestId += 1;
  abortLoad();
  abortPassword();
  loading.value = true;
  verifying.value = false;
  album.value = null;
  error.value = '';
  requiresPassword.value = false;
  passwordError.value = '';
  lightbox.value = { visible: false, file: null, index: 0 };
  loadAlbum();
});

onMounted(() => {
  loadAlbum();
});

onBeforeUnmount(() => {
  loadRequestId += 1;
  passwordRequestId += 1;
  abortLoad();
  abortPassword();
});
</script>
