<template>
  <div
    class="sales-editorial-theme login-editorial-backdrop flex min-h-dvh flex-col justify-center bg-(--bg-page) px-5 pt-[max(2.5rem,env(safe-area-inset-top))] pb-[max(2.5rem,env(safe-area-inset-bottom))] font-sans text-(--text-main) antialiased"
  >
    <div class="mx-auto w-full max-w-[420px]">
      <!-- Editorial Brand Masthead -->
      <header class="sales-stagger-item mb-8 text-center" style="--sales-stagger-idx: 0">
        <p
          class="sales-editorial-mono mb-2.5 text-[11px] font-medium tracking-[0.22em] uppercase"
          style="color: var(--sales-gold-deep)"
        >
          {{ t('auth.brandEyebrow', 'UNIFIED WORKSPACE · B1OCK INDEX') }}
        </p>
        <h1
          class="sales-editorial-serif inline-flex items-baseline justify-center gap-2 text-4xl font-normal tracking-tight text-(--text-main)"
        >
          <BrandLogo
            variant="wordmark"
            size="auto"
            class="h-[0.72em] translate-y-[0.02em]"
          /><span class="sr-only">B1OCK </span><span class="italic">Index</span>
        </h1>
        <p class="mt-2.5 text-sm text-(--text-secondary)">
          {{ t('auth.subtitle') }}
        </p>
      </header>

      <!-- Editorial Ivory / Obsidian Unified Login Card -->
      <section
        class="sales-stagger-item overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card)"
        style="box-shadow: var(--shadow-card); --sales-stagger-idx: 1"
      >
        <div class="relative overflow-hidden">
          <transition name="fade-slide-up" mode="out-in">
            <!-- 登录表单 -->
            <form
              v-if="!redirecting"
              key="login-form"
              class="space-y-5 p-6 sm:p-8"
              @submit.prevent="handleLogin"
            >
              <!-- 会话过期柔和提示 -->
              <div
                v-if="sessionNotice && !error"
                class="flex items-center gap-2 rounded-lg border border-(--border-warning) bg-(--color-warning-bg) px-3 py-2.5 text-xs font-medium text-(--color-warning-text)"
                role="status"
                aria-live="polite"
                data-testid="login-session-notice"
              >
                <AppIcon name="exclamation-triangle" class="size-4 shrink-0" />
                <span>{{ sessionNotice }}</span>
              </div>

              <!-- 账号 / 手机号 -->
              <div>
                <AppInput
                  id="login-username"
                  v-model="username"
                  name="username"
                  :label="t('auth.username')"
                  type="text"
                  size="lg"
                  required
                  autocomplete="username"
                  autocorrect="off"
                  autocapitalize="none"
                  spellcheck="false"
                  enterkeyhint="next"
                  :placeholder="t('auth.usernamePlaceholder')"
                >
                  <template #prepend>
                    <AppIcon name="user" class="size-5 text-(--text-muted)" />
                  </template>
                </AppInput>
              </div>

              <!-- 密码 -->
              <div>
                <AppInput
                  id="login-password"
                  v-model="password"
                  name="password"
                  :label="t('auth.password')"
                  :type="showPassword ? 'text' : 'password'"
                  size="lg"
                  :placeholder="t('auth.passwordPlaceholder')"
                  required
                  autocomplete="current-password"
                  enterkeyhint="done"
                >
                  <template #prepend>
                    <AppIcon name="lock-closed" class="size-5 text-(--text-muted)" />
                  </template>
                  <template #append>
                    <AppButton
                      variant="ghost"
                      size="sm"
                      :aria-label="showPassword ? t('auth.hidePassword') : t('auth.showPassword')"
                      class="sales-spring-press !size-9 !gap-0 !rounded-lg !p-0 text-(--text-muted) hover:bg-(--bg-hover) hover:text-(--text-main) [&_span]:hidden"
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

              <!-- Cloudflare Turnstile 人机验证 -->
              <div v-if="turnstileEnabled" class="space-y-2">
                <div class="flex justify-center overflow-x-auto">
                  <div
                    ref="turnstileContainer"
                    class="cf-turnstile"
                    :data-theme="turnstileTheme"
                  ></div>
                </div>
                <!-- 人机验证加载失败或超时：明示原因、支持手动重试并放行登录尝试 -->
                <div
                  v-if="turnstileLoadFailed"
                  class="flex items-center justify-between gap-2 rounded-lg border border-(--border-warning) bg-(--color-warning-bg) px-3 py-2 text-xs text-(--color-warning-text)"
                >
                  <div class="flex items-center gap-2">
                    <AppIcon name="exclamation-triangle" class="size-3.5 shrink-0" />
                    <span>{{ t('auth.turnstileLoadFailed') }}</span>
                  </div>
                  <AppButton
                    variant="ghost"
                    size="sm"
                    class="shrink-0 !px-2 !py-1 !text-xs"
                    :text="t('auth.turnstileRetry', '重新验证')"
                    data-testid="turnstile-retry-btn"
                    @click="retryTurnstileWidget"
                  />
                </div>
              </div>

              <!-- 错误提示（无障碍 alert + 抖动反馈） -->
              <Transition name="sales-panel-fade">
                <div
                  v-if="error"
                  :key="`login-err-${errorAttempt}-${error}`"
                  class="sales-shake flex items-center justify-center gap-2 rounded-lg border border-(--border-danger) bg-(--color-danger-bg) px-3 py-2.5 text-xs font-medium text-(--color-danger-text)"
                  role="alert"
                  aria-live="assertive"
                  data-testid="login-error"
                >
                  <AppIcon name="exclamation-triangle" class="size-4 shrink-0" />
                  <span>{{ error }}</span>
                </div>
              </Transition>

              <!-- 登录按钮 -->
              <AppButton
                type="submit"
                variant="primary"
                block
                size="lg"
                class="sales-spring-press !h-12 !rounded-xl tracking-wide"
                :loading="loading"
                :disabled="loading || isWaitingForTurnstile"
                :text="
                  loading
                    ? t('auth.loggingIn')
                    : isWaitingForTurnstile
                      ? t('auth.verifying')
                      : t('auth.loginButton')
                "
              >
                <template #icon-left>
                  <AppIcon
                    v-if="!loading && !isWaitingForTurnstile"
                    name="arrow-left-on-rectangle"
                    class="size-5"
                  />
                </template>
              </AppButton>

              <!-- 卡片底栏安全说明 -->
              <div
                class="flex items-center justify-center gap-1.5 border-t border-(--border-subtle) pt-4 text-[11px] text-(--text-muted)"
              >
                <AppIcon name="shield-check" class="size-3.5 shrink-0 text-(--color-success-text)" />
                <span>{{ t('auth.securityNote', '双令牌加密会话 · 实时设备风控保护') }}</span>
              </div>
            </form>

            <!-- 登录成功转场态 -->
            <div
              v-else
              key="login-success"
              class="flex flex-col items-center justify-center px-8 py-14 text-center"
            >
              <div class="relative mb-6">
                <div
                  class="absolute inset-0 size-16 animate-ping rounded-full opacity-25"
                  style="background-color: var(--sales-gold)"
                ></div>
                <div
                  class="relative flex size-16 items-center justify-center rounded-full bg-(--color-primary) text-(--text-inverse) shadow-lg"
                >
                  <AppIcon name="check" class="size-8" stroke-width="3" />
                </div>
              </div>
              <h2 class="sales-editorial-serif mb-2 text-2xl font-medium text-(--text-main)">
                {{ t('auth.loginSuccess') }}
              </h2>
              <div class="flex items-center gap-2 text-sm text-(--text-secondary)">
                <AppIcon name="spinner" class="size-4 animate-spin" />
                <span>{{ t('auth.preparingWorkspace') }}</span>
              </div>
            </div>
          </transition>
        </div>
      </section>

      <!-- 简洁品牌页脚 -->
      <footer class="mt-7 text-center text-xs text-(--text-muted)">
        <a
          href="https://github.com/lelouch0823/kk-life"
          target="_blank"
          rel="noopener noreferrer"
          class="inline-flex items-center gap-1.5 transition-colors hover:text-(--text-main)"
        >
          <AppIcon name="github" class="size-3.5" />
          <span>B1OCK Index</span>
        </a>
      </footer>
    </div>
  </div>
</template>

<script setup>
import { computed, ref, nextTick, onBeforeMount, onMounted, onUnmounted } from 'vue';
import { useRouter } from 'vue-router';
import { useAuth } from '@/composables/useAuth';
import { useToast } from '@/composables/useToast';
import { useI18n } from '@/composables/useI18n';
import { API } from '@/utils/constants';
import { request } from '@/utils/http-core';
import { isAppError } from '@/utils/app-error';
import { consumeTurnstileConfig, ensureTurnstileScriptLoaded } from '@/utils/turnstile';
import AppButton from '@/components/ui/AppButton.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import BrandLogo from '@/components/ui/BrandLogo.vue';

const { hydrateAuthFromLogin } = useAuth();
const { addToast } = useToast();
const { t } = useI18n();
const router = useRouter();

const username = ref('');
const password = ref('');
const showPassword = ref(false);
const loading = ref(false);
const redirecting = ref(false);
const error = ref('');
const errorAttempt = ref(0);
const turnstileToken = ref('');
const turnstileContainer = ref(null);
const turnstileEnabled = ref(false);
const turnstileSiteKey = ref('');

const detectTurnstileTheme = () => {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
};

const turnstileTheme = ref(detectTurnstileTheme());
// Turnstile 脚本加载/渲染失败标记：放行登录尝试并由后端校验兜底，
// 避免脚本被网络拦截时按钮永久禁用、用户无解释地卡在登录页
const turnstileLoadFailed = ref(false);

const isWaitingForTurnstile = computed(
  () => turnstileEnabled.value && !turnstileToken.value && !turnstileLoadFailed.value
);

const sessionNotice = computed(() => {
  const reason = router.currentRoute.value?.query?.reason;
  if (reason === 'expired') {
    return t('auth.sessionExpired', '当前会话已失效，请重新登录');
  }
  return '';
});

const TURNSTILE_VERIFY_TIMEOUT_MS = 15000;

let redirectTimer = null;
let turnstilePollInterval = null;
let turnstileVerifyTimeout = null;
let turnstileWidgetId = null;
let turnstileScriptEl = null;
let turnstileScriptLoadHandler = null;
let turnstileRendered = false;
let isUnmounted = false;

const clearTurnstileVerifyTimeout = () => {
  if (turnstileVerifyTimeout) {
    clearTimeout(turnstileVerifyTimeout);
    turnstileVerifyTimeout = null;
  }
};

// Turnstile 回调（挂在当前组件引用上，卸载时仅清理自身回调避免误删后续挂载实例）
const handleTurnstileSuccessCallback = (token) => {
  clearTurnstileVerifyTimeout();
  turnstileToken.value = token;
  turnstileLoadFailed.value = false;
};

if (typeof window !== 'undefined') {
  window.onTurnstileSuccess = handleTurnstileSuccessCallback;
}

// redirect 参数完全受控于 URL，必须做同源路径白名单校验（防御纵深）：
// 仅接受以单个 '/' 开头的站内路径，拒绝 '//evil.com'、'http://...' 等形式
const sanitizeRedirect = (value) => {
  const raw = typeof value === 'string' ? value : '';
  return raw.startsWith('/') && !raw.startsWith('//') ? raw : '';
};

const resetTurnstileWidget = () => {
  if (typeof window !== 'undefined' && window.turnstile && turnstileEnabled.value) {
    try {
      if (turnstileWidgetId !== null && turnstileWidgetId !== undefined) {
        window.turnstile.reset(turnstileWidgetId);
      } else {
        window.turnstile.reset();
      }
    } catch {
      // 重置阶段忽略已销毁容器的异常
    }
    turnstileToken.value = '';
  }
};

const resolvePostLoginTarget = (loginData) => {
  if (loginData?.mustChangePassword) {
    return '/change-password';
  }
  const redirect = sanitizeRedirect(router.currentRoute.value.query.redirect);
  const canAdmin = loginData?.capabilities?.canAccessAdmin ?? true;
  const canSales = loginData?.capabilities?.canAccessSales ?? false;

  if (redirect) {
    if (redirect.startsWith('/admin') && canAdmin) return redirect;
    if (redirect.startsWith('/sales') && canSales) return redirect;
    if (!redirect.startsWith('/admin') && !redirect.startsWith('/sales') && redirect !== '/login') {
      return redirect;
    }
  }
  return (
    loginData?.defaultHome ||
    (canAdmin ? '/admin/dashboard' : canSales ? '/sales' : '/admin/forbidden')
  );
};

const handleLogin = async () => {
  if (loading.value || redirecting.value || isWaitingForTurnstile.value) return;

  const trimmedIdentifier = username.value.trim();
  if (!trimmedIdentifier || !password.value) {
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
        username: trimmedIdentifier,
        password: password.value,
        turnstileToken: turnstileToken.value,
      }),
      credentials: 'include',
    });

    const result = await response.json();

    if (result?.success) {
      hydrateAuthFromLogin(result.data);
      redirecting.value = true;
      addToast({ message: t('auth.loginSuccess'), type: 'success' });

      const targetPath = resolvePostLoginTarget(result.data);
      // 平滑跳转（保存 timer 引用供 onUnmounted 清理）
      if (redirectTimer) clearTimeout(redirectTimer);
      redirectTimer = setTimeout(() => {
        redirectTimer = null;
        router.push(targetPath);
      }, 600);
    } else {
      loading.value = false;
      resetTurnstileWidget();

      const msg = result?.error || result?.message || t('common.invalidCredentials');
      errorAttempt.value += 1;
      error.value = msg;
      addToast({ message: msg, type: 'error' });
    }
  } catch (err) {
    loading.value = false;
    resetTurnstileWidget();
    console.error('Login error:', err);
    errorAttempt.value += 1;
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

const clearTurnstileWaiters = () => {
  if (turnstilePollInterval) {
    clearInterval(turnstilePollInterval);
    turnstilePollInterval = null;
  }
  clearTurnstileVerifyTimeout();
  if (turnstileScriptEl && turnstileScriptLoadHandler) {
    turnstileScriptEl.removeEventListener('load', turnstileScriptLoadHandler);
    turnstileScriptEl = null;
    turnstileScriptLoadHandler = null;
  }
};

const armTurnstileVerifyTimeout = () => {
  clearTurnstileVerifyTimeout();
  turnstileVerifyTimeout = setTimeout(() => {
    turnstileVerifyTimeout = null;
    if (!isUnmounted && turnstileEnabled.value && !turnstileToken.value) {
      console.warn('Turnstile verification timeout');
      turnstileLoadFailed.value = true;
    }
  }, TURNSTILE_VERIFY_TIMEOUT_MS);
};

const tryRenderTurnstile = () => {
  if (isUnmounted || turnstileRendered) return true;
  if (typeof window === 'undefined' || !window.turnstile || !turnstileContainer.value) {
    return false;
  }
  clearTurnstileWaiters();
  turnstileRendered = true;
  const mountWidget = () => {
    if (isUnmounted || typeof window === 'undefined' || !window.turnstile || !turnstileContainer.value) {
      return;
    }
    try {
      turnstileWidgetId = window.turnstile.render(turnstileContainer.value, {
        sitekey: turnstileSiteKey.value,
        theme: turnstileTheme.value,
        callback: (token) => {
          clearTurnstileVerifyTimeout();
          turnstileToken.value = token;
          turnstileLoadFailed.value = false;
        },
        'expired-callback': () => {
          turnstileToken.value = '';
          resetTurnstileWidget();
        },
        'error-callback': (code) => {
          clearTurnstileVerifyTimeout();
          console.warn('Turnstile error:', code);
          turnstileToken.value = '';
          turnstileLoadFailed.value = true;
        },
      });
      armTurnstileVerifyTimeout();
    } catch (e) {
      turnstileRendered = false;
      console.error('Turnstile render error:', e);
      turnstileLoadFailed.value = true;
    }
  };
  if (typeof window.turnstile.ready === 'function') {
    window.turnstile.ready(mountWidget);
  } else {
    mountWidget();
  }
  return true;
};

// 立即尝试渲染 Turnstile，若脚本尚未就绪则按需注入并通过 load 事件 + 50ms 轮询等待
const waitForTurnstile = async () => {
  clearTurnstileWaiters();
  await nextTick();
  if (tryRenderTurnstile()) return;

  const scriptEl = ensureTurnstileScriptLoaded();
  if (scriptEl) {
    turnstileScriptEl = scriptEl;
    turnstileScriptLoadHandler = () => {
      tryRenderTurnstile();
    };
    scriptEl.addEventListener('load', turnstileScriptLoadHandler, { once: true });
  }

  let attempts = 0;
  const maxAttempts = 240; // 12 seconds（兼容弱网环境加载）
  turnstilePollInterval = setInterval(() => {
    attempts++;
    if (tryRenderTurnstile()) {
      return;
    }
    if (attempts >= maxAttempts) {
      clearTurnstileWaiters();
      console.warn('Turnstile load timeout');
      turnstileLoadFailed.value = true;
    }
  }, 50);
};

const retryTurnstileWidget = () => {
  if (!turnstileEnabled.value) return;
  clearTurnstileWaiters();
  if (
    typeof window !== 'undefined' &&
    window.turnstile &&
    typeof window.turnstile.remove === 'function' &&
    turnstileWidgetId !== null &&
    turnstileWidgetId !== undefined
  ) {
    try {
      window.turnstile.remove(turnstileWidgetId);
    } catch {
      // 忽略旧实例移除异常
    }
  }
  turnstileWidgetId = null;
  turnstileRendered = false;
  turnstileToken.value = '';
  turnstileLoadFailed.value = false;
  void waitForTurnstile();
};

onBeforeMount(async () => {
  // 优先消费路由守卫并发预取的 Turnstile 配置，消除串行等待
  try {
    const config = await consumeTurnstileConfig({ scope: 'login' });
    if (!isUnmounted && config?.enabled && config.siteKey) {
      turnstileEnabled.value = true;
      turnstileSiteKey.value = config.siteKey;
      void waitForTurnstile();
    }
  } catch {
    console.warn('Failed to load Turnstile config');
  }
});

onMounted(() => {
  turnstileTheme.value = detectTurnstileTheme();
});

onUnmounted(() => {
  isUnmounted = true;
  if (redirectTimer) {
    clearTimeout(redirectTimer);
    redirectTimer = null;
  }
  clearTurnstileWaiters();
  if (
    typeof window !== 'undefined' &&
    window.turnstile &&
    typeof window.turnstile.remove === 'function' &&
    turnstileWidgetId !== null &&
    turnstileWidgetId !== undefined
  ) {
    try {
      window.turnstile.remove(turnstileWidgetId);
    } catch {
      // 卸载阶段忽略已销毁容器的移除异常
    }
    turnstileWidgetId = null;
  }
  if (typeof window !== 'undefined' && window.onTurnstileSuccess === handleTurnstileSuccessCallback) {
    delete window.onTurnstileSuccess;
  }
});
</script>

<style scoped>
/* Editorial 暖象牙/曜石双色柔光氛围（仅引用语义 token） */
.login-editorial-backdrop {
  background-image:
    radial-gradient(ellipse 68% 50% at 50% 0%, var(--sales-gold-soft) 0%, transparent 70%),
    radial-gradient(ellipse 50% 40% at 85% 92%, var(--bg-muted) 0%, transparent 65%);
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
