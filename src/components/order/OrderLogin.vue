<template>
  <div
    class="sales-editorial-theme flex min-h-dvh flex-col justify-center bg-(--bg-page) px-5 pt-[max(2.5rem,env(safe-area-inset-top))] pb-[max(2.5rem,env(safe-area-inset-bottom))]"
  >
    <div class="mx-auto w-full max-w-sm">
      <!-- Editorial Brand Masthead -->
      <header class="sales-stagger-item mb-9 text-center" style="--sales-stagger-idx: 0">
        <BrandLogo variant="mark" size="lg" class="mx-auto mb-4" />
        <p
          class="sales-editorial-mono mb-2 text-[11px] font-medium tracking-[0.22em] uppercase"
          style="color: var(--sales-gold-deep)"
        >
          {{ t('sales.login.eyebrow', 'PRIVATE CLIENTELING · SALES ATELIER') }}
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
        <p class="mt-2 text-sm text-(--text-secondary)">
          {{ t('sales.login.subtitle', '使用顾问账号与密码登录工作台') }}
        </p>
      </header>

      <!-- Editorial Ivory / Obsidian Login Card -->
      <section
        class="sales-stagger-item rounded-xl border border-(--border-color) bg-(--bg-card) p-6 sm:p-7"
        style="box-shadow: var(--shadow-card); --sales-stagger-idx: 1"
      >
        <form class="space-y-5" @submit.prevent="handleSubmit">
          <div>
            <label
              for="sales-login-username"
              class="mb-2 block text-xs font-medium tracking-wide text-(--text-secondary)"
            >
              {{ t('sales.login.usernameLabel', '手机号或顾问姓名') }}
            </label>
            <AppInput
              id="sales-login-username"
              v-model="username"
              name="username"
              type="text"
              size="lg"
              autocomplete="username"
              autocorrect="off"
              autocapitalize="none"
              spellcheck="false"
              enterkeyhint="next"
              :placeholder="t('sales.login.usernamePlaceholder', '请输入绑定手机号或顾问姓名')"
            />
          </div>

          <div>
            <label
              for="sales-login-password"
              class="mb-2 block text-xs font-medium tracking-wide text-(--text-secondary)"
            >
              {{ t('auth.password') }}
            </label>
            <div class="relative">
              <AppInput
                id="sales-login-password"
                v-model="password"
                name="password"
                :type="showPassword ? 'text' : 'password'"
                size="lg"
                autocomplete="current-password"
                enterkeyhint="done"
                :placeholder="t('auth.passwordPlaceholder')"
                class="pr-12"
              />
              <AppButton
                variant="ghost"
                size="sm"
                :aria-label="showPassword ? t('auth.hidePassword') : t('auth.showPassword')"
                class="sales-spring-press absolute top-1/2 right-1 !size-11 -translate-y-1/2 !gap-0 !rounded-lg !p-0 text-(--text-muted) hover:bg-(--bg-hover) hover:text-(--text-main) [&_span]:hidden"
                @click="showPassword = !showPassword"
              >
                <template #icon-left>
                  <AppIcon v-if="showPassword" name="eye-slash" class="size-5" />
                  <AppIcon v-else name="eye" class="size-5" />
                </template>
              </AppButton>
            </div>
          </div>

          <!-- Cloudflare Turnstile 人机验证 -->
          <div v-if="turnstileEnabled" class="space-y-2">
            <div class="flex justify-center overflow-x-auto">
              <div
                ref="turnstileContainer"
                class="cf-turnstile"
                :data-sitekey="turnstileSiteKey"
                :data-theme="turnstileTheme"
              ></div>
            </div>
            <div
              v-if="turnstileLoadFailed"
              class="flex items-center gap-2 rounded-lg bg-(--color-warning-bg) px-3 py-2 text-xs text-(--color-warning-text)"
            >
              <AppIcon name="exclamation-triangle" class="size-3.5 shrink-0" />
              <span>{{ t('auth.turnstileLoadFailed') }}</span>
            </div>
          </div>

          <AppButton
            type="submit"
            :disabled="!canSubmit || isSubmitting || isWaitingForTurnstile"
            :loading="isSubmitting"
            :loading-text="t('auth.loggingIn')"
            size="lg"
            block
            class="sales-spring-press !h-12 !rounded-lg tracking-wide"
          >
            {{ isWaitingForTurnstile ? t('auth.verifying') : t('auth.loginButton') }}
          </AppButton>

          <!-- 错误提示 -->
          <Transition name="sales-panel-fade">
            <p
              v-if="error"
              :key="`login-err-${errorAttempt}-${error}`"
              class="sales-shake rounded-lg border border-(--border-danger) bg-(--color-danger-bg) px-3 py-2.5 text-center text-xs font-medium text-(--color-danger-text)"
              role="alert"
              aria-live="assertive"
              data-testid="login-error"
            >
              {{ error }}
            </p>
          </Transition>
        </form>

        <div class="mt-5 flex items-center justify-center gap-1.5 border-t border-(--border-subtle) pt-4 text-[11px] text-(--text-muted)">
          <AppIcon name="shield-check" class="size-3.5 text-(--color-success-text)" />
          <span>{{ t('sales.login.securityNote', '双令牌加密会话 · 实时设备风控保护') }}</span>
        </div>
      </section>

      <p class="mt-7 text-center text-xs text-(--text-muted)">
        {{ t('gallery.poweredBy') }}
      </p>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, nextTick, onBeforeMount, onMounted, onUnmounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { consumeTurnstileConfig } from '@/utils/turnstile';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import BrandLogo from '@/components/ui/BrandLogo.vue';

const props = defineProps({
  error: { type: String, default: '' },
  onSubmit: { type: Function, default: () => {} },
});

const { t } = useI18n();

const detectTurnstileTheme = () => {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
};

const username = ref('');
const password = ref('');
const showPassword = ref(false);
const isSubmitting = ref(false);
const errorAttempt = ref(0);

const turnstileEnabled = ref(false);
const turnstileSiteKey = ref('');
const turnstileToken = ref('');
const turnstileContainer = ref(null);
const turnstileTheme = ref(detectTurnstileTheme());
const turnstileLoadFailed = ref(false);

let turnstilePollInterval = null;
let turnstileWidgetId = null;
let turnstileScriptEl = null;
let turnstileScriptLoadHandler = null;
let turnstileRendered = false;
let isUnmounted = false;

const canSubmit = computed(() => Boolean(username.value.trim() && password.value));
const isWaitingForTurnstile = computed(
  () => turnstileEnabled.value && !turnstileToken.value && !turnstileLoadFailed.value
);

const clearTurnstileWaiters = () => {
  if (turnstilePollInterval) {
    clearInterval(turnstilePollInterval);
    turnstilePollInterval = null;
  }
  if (turnstileScriptEl && turnstileScriptLoadHandler) {
    turnstileScriptEl.removeEventListener('load', turnstileScriptLoadHandler);
    turnstileScriptEl = null;
    turnstileScriptLoadHandler = null;
  }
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

const tryRenderTurnstile = () => {
  if (isUnmounted || turnstileRendered) return true;
  if (typeof window === 'undefined' || !window.turnstile || !turnstileContainer.value) {
    return false;
  }
  clearTurnstileWaiters();
  turnstileRendered = true;
  try {
    turnstileWidgetId = window.turnstile.render(turnstileContainer.value, {
      sitekey: turnstileSiteKey.value,
      theme: turnstileTheme.value,
      callback: (token) => {
        turnstileToken.value = token;
        turnstileLoadFailed.value = false;
      },
      'expired-callback': () => {
        turnstileToken.value = '';
        resetTurnstileWidget();
      },
      'error-callback': (code) => {
        console.warn('Sales Turnstile error:', code);
        turnstileToken.value = '';
        turnstileLoadFailed.value = true;
      },
    });
  } catch (err) {
    turnstileRendered = false;
    console.error('Sales Turnstile render error:', err);
    turnstileLoadFailed.value = true;
  }
  return true;
};

const waitForTurnstile = async () => {
  clearTurnstileWaiters();
  await nextTick();
  if (tryRenderTurnstile()) return;

  if (typeof document !== 'undefined') {
    const scriptEl = document.querySelector(
      'script[src*="challenges.cloudflare.com/turnstile/v0/api.js"]'
    );
    if (scriptEl) {
      turnstileScriptEl = scriptEl;
      turnstileScriptLoadHandler = () => {
        tryRenderTurnstile();
      };
      scriptEl.addEventListener('load', turnstileScriptLoadHandler, { once: true });
    }
  }

  let attempts = 0;
  const maxAttempts = 240; // 12s（兼容弱网加载）
  turnstilePollInterval = setInterval(() => {
    attempts += 1;
    if (tryRenderTurnstile()) {
      return;
    }
    if (attempts >= maxAttempts) {
      clearTurnstileWaiters();
      console.warn('Sales Turnstile load timeout');
      turnstileLoadFailed.value = true;
    }
  }, 50);
};

onBeforeMount(async () => {
  try {
    const config = await consumeTurnstileConfig({ scope: 'login' });
    if (!isUnmounted && config?.enabled && config.siteKey) {
      turnstileEnabled.value = true;
      turnstileSiteKey.value = config.siteKey;
      void waitForTurnstile();
    }
  } catch {
    console.warn('Failed to load sales Turnstile config');
  }
});

onMounted(() => {
  turnstileTheme.value = detectTurnstileTheme();
});

onUnmounted(() => {
  isUnmounted = true;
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
});

const handleSubmit = async () => {
  if (!canSubmit.value || isSubmitting.value || isWaitingForTurnstile.value) return;

  isSubmitting.value = true;
  errorAttempt.value += 1;
  let succeeded = false;
  try {
    const payload = {
      username: username.value.trim(),
      password: password.value,
    };
    if (turnstileToken.value) {
      payload.turnstileToken = turnstileToken.value;
    }
    const result = await props.onSubmit(payload);
    succeeded = result === true || result?.success === true;
  } finally {
    isSubmitting.value = false;
    if (!isUnmounted && !succeeded && turnstileEnabled.value) {
      resetTurnstileWidget();
    }
  }
};
</script>
