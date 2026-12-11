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

          <AppButton
            type="submit"
            :disabled="!canSubmit || isSubmitting"
            :loading="isSubmitting"
            :loading-text="t('auth.loggingIn')"
            size="lg"
            block
            class="sales-spring-press !h-12 !rounded-lg tracking-wide"
          >
            {{ t('auth.loginButton') }}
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
import { ref, computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import BrandLogo from '@/components/ui/BrandLogo.vue';

const props = defineProps({
  error: { type: String, default: '' },
  onSubmit: { type: Function, default: () => {} },
});

const { t } = useI18n();

const username = ref('');
const password = ref('');
const showPassword = ref(false);
const isSubmitting = ref(false);
const errorAttempt = ref(0);

const canSubmit = computed(() => Boolean(username.value.trim() && password.value));

const handleSubmit = async () => {
  if (!canSubmit.value || isSubmitting.value) return;

  isSubmitting.value = true;
  errorAttempt.value += 1;
  try {
    await props.onSubmit({
      username: username.value.trim(),
      password: password.value,
    });
  } finally {
    isSubmitting.value = false;
  }
};
</script>
