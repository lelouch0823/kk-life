<template>
  <div
    class="bg-pattern flex min-h-screen items-center justify-center bg-(--bg-page) p-4 font-sans text-(--text-main) antialiased"
  >
    <div class="w-full max-w-md">
      <!-- 登录卡片 -->
      <div
        class="animate-scale-in shadow-glass overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card)/95 ring-1 ring-(--border-color)/50 backdrop-blur-xl"
      >
        <!-- 头部 -->
        <div class="px-8 pt-10 pb-6 text-center">
          <!-- Logo -->
          <div class="mx-auto mb-6 flex justify-center">
            <BrandLogo variant="tile" size="xl" :decorative="false" class="rounded-[18px] shadow-lg" />
          </div>
          <h1 class="text-primary mb-2 text-2xl font-bold">{{ t('auth.welcome') }}</h1>
          <p class="text-sm text-(--text-secondary)">{{ t('auth.subtitle') }}</p>
        </div>

        <!-- 登录与转场容器 -->
        <div class="relative overflow-hidden">
          <transition name="fade-slide-up" mode="out-in">
            <!-- 登录表单 -->
            <form v-if="!redirecting" class="px-8 pb-10" @submit.prevent="handleLogin">
              <!-- 用户名 -->
              <div class="mb-5">
                <AppInput
                  v-model="username"
                  :label="t('auth.username')"
                  type="text"
                  required
                  autocomplete="username"
                  :placeholder="t('auth.usernamePlaceholder')"
                >
                  <template #prepend>
                    <AppIcon name="user" class="text-secondary size-5" />
                  </template>
                </AppInput>
              </div>

              <!-- 密码 -->
              <div class="mb-6">
                <AppInput
                  v-model="password"
                  :label="t('auth.password')"
                  :type="showPassword ? 'text' : 'password'"
                  :placeholder="t('auth.passwordPlaceholder')"
                  required
                  autocomplete="current-password"
                  @keyup.enter="handleLogin"
                >
                  <template #prepend>
                    <AppIcon name="lock-closed" class="size-5" />
                  </template>
                  <template #append>
                    <AppButton
                      variant="ghost"
                      :aria-label="showPassword ? t('auth.hidePassword') : t('auth.showPassword')"
                      class="hover:text-primary hover:bg-transparent !h-auto !p-1.5 text-(--text-muted)"
                      @click="showPassword = !showPassword"
                    >
                      <template #icon-left>
                        <AppIcon v-if="!showPassword" name="eye" class="size-5" />
                        <AppIcon v-else name="eye-slash" class="size-5" />
                      </template>
                    </AppButton>
                  </template>
                </AppInput>
              </div>

              <!-- Cloudflare Turnstile Widget -->
              <template v-if="turnstileEnabled">
                <div
                  ref="turnstileContainer"
                  class="cf-turnstile"
                  :data-sitekey="turnstileSiteKey"
                  data-callback="onTurnstileSuccess"
                  :data-theme="turnstileTheme"
                ></div>
                <!-- 人机验证脚本加载失败：明示原因并放行登录尝试，
                     由后端校验兜底（此前仅 console.warn，按钮永久禁用且无提示） -->
                <div
                  v-if="turnstileLoadFailed"
                  class="mt-2 flex items-center gap-2 rounded-lg bg-(--color-warning-bg) px-3 py-2 text-xs text-(--color-warning-text)"
                >
                  <AppIcon name="exclamation-triangle" class="size-3.5 shrink-0" />
                  <span>{{ t('auth.turnstileLoadFailed') }}</span>
                </div>
                <div class="mb-6"></div>
              </template>

              <!-- 错误提示 -->
              <div
                v-if="error"
                class="mb-4 flex items-center gap-2 rounded-lg bg-(--color-danger-bg) px-3 py-2 text-sm text-(--color-danger-text)"
              >
                <AppIcon name="exclamation-triangle" class="size-4 shrink-0" />
                <span>{{ error }}</span>
              </div>

              <!-- 登录按钮 -->
              <AppButton
                type="submit"
                variant="primary"
                block
                size="lg"
                :loading="loading"
                :disabled="loading || (turnstileEnabled && !turnstileToken && !turnstileLoadFailed)"
                :text="
                  loading
                    ? t('auth.loggingIn')
                    : turnstileEnabled && !turnstileToken && !turnstileLoadFailed
                      ? t('auth.verifying')
                      : t('auth.loginButton')
                "
              >
                <template #icon-left>
                  <AppIcon
                    v-if="!loading && (!turnstileEnabled || turnstileToken || turnstileLoadFailed)"
                    name="arrow-left-on-rectangle"
                    class="size-5"
                  />
                </template>
              </AppButton>
            </form>

            <!-- 成功转场状态 -->
            <div
              v-else
              class="flex flex-col items-center justify-center px-8 pt-4 pb-16 text-center"
            >
              <div class="relative mb-6">
                <div class="bg-primary/20 absolute inset-0 size-16 animate-ping rounded-full"></div>
                <div
                  class="bg-primary relative flex size-16 items-center justify-center rounded-full text-(--text-inverse) shadow-lg"
                >
                  <AppIcon name="check" class="size-8" stroke-width="3" />
                </div>
              </div>
              <h2 class="text-primary mb-2 text-xl font-bold italic leading-tight pb-0.5">
                {{ t('auth.loginSuccess') }}
              </h2>
              <div class="flex items-center gap-2 text-sm text-(--text-secondary)">
                <AppIcon name="spinner" class="size-4 animate-spin" />
                <span>{{ t('auth.preparingWorkspace') }}</span>
              </div>
            </div>
          </transition>
        </div>
      </div>

      <!-- 底部链接 -->
      <div class="text-secondary mt-8 text-center text-sm">
        <a
          href="https://github.com/lelouch0823/kk-life"
          target="_blank"
          rel="noopener noreferrer"
          class="hover:text-primary inline-flex items-center gap-1 transition-colors"
        >
          <AppIcon name="github" class="size-4" />
          <span>B1OCK Index</span>
        </a>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, onBeforeMount, onMounted, onUnmounted } from 'vue';
import { useRouter } from 'vue-router';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import { API } from '@/utils/constants';
import { request } from '@/utils/http-core';
import { isAppError } from '@/utils/app-error';
import AppButton from '@/components/ui/AppButton.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import BrandLogo from '@/components/ui/BrandLogo.vue';

const { addToast } = useToast();
const { t } = useI18n();
const router = useRouter();

const username = ref('');
const password = ref('');
const showPassword = ref(false);
const loading = ref(false);
const redirecting = ref(false);
const error = ref('');
const turnstileToken = ref('');
const turnstileContainer = ref(null);
const turnstileEnabled = ref(false);
const turnstileSiteKey = ref('');
const turnstileTheme = ref('light');
// Turnstile 脚本加载/渲染失败标记：放行登录尝试并由后端校验兜底，
// 避免脚本被网络拦截时按钮永久禁用、用户无解释地卡在登录页
const turnstileLoadFailed = ref(false);

const detectTurnstileTheme = () => {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
};

let redirectTimer = null;
let turnstilePollInterval = null;

// Turnstile 回调（挂在当前组件引用上，卸载时仅清理自身回调避免误删后续挂载实例）
const handleTurnstileSuccessCallback = (token) => {
  turnstileToken.value = token;
};

if (typeof window !== 'undefined') {
  window.onTurnstileSuccess = handleTurnstileSuccessCallback;
}

// 登录成功后的检查已被移除，由路由守卫处理

// 获取配置
// redirect 参数完全受控于 URL，必须做同源路径白名单校验（防御纵深）：
// 仅接受以单个 '/' 开头的站内路径，拒绝 '//evil.com'、'http://...' 等形式
const sanitizeRedirect = (value) => {
  const raw = typeof value === 'string' ? value : '';
  return raw.startsWith('/') && !raw.startsWith('//') ? raw : '';
};

const resetTurnstileWidget = () => {
  if (typeof window !== 'undefined' && window.turnstile && turnstileEnabled.value) {
    window.turnstile.reset();
    turnstileToken.value = '';
  }
};

const handleLogin = async () => {
  if (loading.value || redirecting.value) return;

  if (!username.value || !password.value) {
    addToast({ message: t('auth.inputRequired'), type: 'warning' });
    return;
  }

  loading.value = true;
  error.value = '';

  try {
    const response = await request(API.LOGIN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: username.value,
        password: password.value,
        turnstileToken: turnstileToken.value,
      }),
      credentials: 'include',
    });

    const result = await response.json();

    if (result?.success) {
      redirecting.value = true;
      addToast({ message: t('auth.loginSuccess'), type: 'success' });

      // 平滑跳转（保存 timer 引用供 onUnmounted 清理）
      if (redirectTimer) clearTimeout(redirectTimer);
      redirectTimer = setTimeout(() => {
        redirectTimer = null;
        // 使用 router 跳转代替 window.location
        router.push(sanitizeRedirect(router.currentRoute.value.query.redirect) || '/admin');
      }, 800);
    } else {
      loading.value = false;
      resetTurnstileWidget();

      const msg = result?.error || result?.message || t('common.invalidCredentials');
      error.value = msg;
      addToast({ message: msg, type: 'error' });
    }
  } catch (err) {
    loading.value = false;
    resetTurnstileWidget();
    console.error('Login error:', err);
    if (isAppError(err) && err.status > 0) {
      const msg = err.data?.error || err.data?.message || err.message || t('common.invalidCredentials');
      error.value = msg;
      addToast({ message: msg, type: 'error' });
    } else {
      error.value = t('auth.loginFailed');
      addToast({ message: t('auth.loginFailed'), type: 'error' });
    }
  }
};

// 轮询检查 Turnstile 是否加载完成
const waitForTurnstile = () => {
  if (turnstilePollInterval) {
    clearInterval(turnstilePollInterval);
    turnstilePollInterval = null;
  }
  let attempts = 0;
  const maxAttempts = 50; // 5 seconds
  turnstilePollInterval = setInterval(() => {
    attempts++;
    if (window.turnstile && turnstileContainer.value) {
      clearInterval(turnstilePollInterval);
      turnstilePollInterval = null;
      try {
        window.turnstile.render(turnstileContainer.value, {
          sitekey: turnstileSiteKey.value,
          callback: (token) => {
            turnstileToken.value = token;
          },
          'error-callback': () => {
            console.warn('Turnstile error');
            turnstileLoadFailed.value = true;
          },
        });
      } catch (e) {
        console.error('Turnstile render error:', e);
        turnstileLoadFailed.value = true;
      }
    } else if (attempts >= maxAttempts) {
      clearInterval(turnstilePollInterval);
      turnstilePollInterval = null;
      console.warn('Turnstile load timeout');
      turnstileLoadFailed.value = true;
    }
  }, 100);
};

onBeforeMount(async () => {
  // 从 API 获取 Turnstile 配置（走 http-core request 享有 30s 超时保护）
  try {
    const configRes = await request(API.TURNSTILE_VERIFY);
    const config = await configRes.json();
    if (config.success && config.data?.enabled) {
      turnstileEnabled.value = true;
      turnstileSiteKey.value = config.data.siteKey;
      waitForTurnstile();
    }
  } catch {
    console.warn('Failed to load Turnstile config');
  }
});

onMounted(() => {
  turnstileTheme.value = detectTurnstileTheme();
});

onUnmounted(() => {
  if (redirectTimer) {
    clearTimeout(redirectTimer);
    redirectTimer = null;
  }
  if (turnstilePollInterval) {
    clearInterval(turnstilePollInterval);
    turnstilePollInterval = null;
  }
  if (typeof window !== 'undefined' && window.onTurnstileSuccess === handleTurnstileSuccessCallback) {
    delete window.onTurnstileSuccess;
  }
});
</script>

<style scoped>
/* 背景 - 柔和的双色渐变 */
.bg-pattern {
  background-image:
    radial-gradient(ellipse at 30% 20%, var(--color-primary-bg) 0%, transparent 60%),
    radial-gradient(ellipse at 70% 80%, var(--color-info-bg) 0%, transparent 60%);
}

/* 进场动画：由下而上渐显 + 微缩放 */
@keyframes scaleIn {
  from {
    opacity: 0;
    transform: scale(0.96) translateY(12px);
  }
  to {
    opacity: 1;
    transform: scale(1) translateY(0);
  }
}

.animate-scale-in {
  animation: scaleIn 0.6s cubic-bezier(0.16, 1, 0.3, 1) forwards;
}
</style>

<style>
/* 转场动画 - 使用 expo 缓动（需全局，Vue transition 类名不受 scoped 约束） */
.fade-slide-up-enter-active,
.fade-slide-up-leave-active {
  transition: all 0.35s cubic-bezier(0.16, 1, 0.3, 1);
}

.fade-slide-up-enter-from {
  opacity: 0;
  transform: translateY(16px);
}

.fade-slide-up-leave-to {
  opacity: 0;
  transform: translateY(-12px);
}
</style>
