<template>
  <div class="flex min-h-screen items-center justify-center bg-(--bg-muted) px-4">
    <div class="w-full max-w-md">
      <div
        class="rounded-2xl border border-(--border-subtle) bg-(--bg-card) p-8 text-center shadow-lg"
      >
        <!-- Logo/Icon -->
        <div
          class="bg-primary/10 mx-auto mb-6 flex size-16 items-center justify-center rounded-2xl"
        >
          <AppIcon name="shield-check" class="text-primary size-8" />
        </div>

        <h2 class="mb-2 text-xl font-semibold text-(--text-main)">
          {{ t('spacePublic.verifyHuman') }}
        </h2>
        <p class="mb-6 text-sm text-(--text-secondary)">{{ t('spacePublic.verifyHint') }}</p>

        <!-- Turnstile Widget（统一封装：含脚本重试、过期/超时恢复与主题语言同步） -->
        <div class="mb-6 flex justify-center">
          <TurnstileChallenge
            ref="challengeRef"
            :site-key="siteKey"
            @verified="handleCallback"
            @expired="handleExpired"
            @error="handleWidgetError"
          />
        </div>

        <!-- Error Message -->
        <p v-if="error" role="alert" class="mb-4 text-sm text-(--color-danger-text)">{{ error }}</p>

        <!-- Loading State -->
        <div
          v-if="verifying"
          class="flex items-center justify-center gap-2 text-(--text-secondary)"
        >
          <AppIcon name="spinner" class="text-primary size-4 animate-spin" />
          <span class="text-sm">{{ t('spacePublic.verifying') }}</span>
        </div>
      </div>

      <!-- Footer -->
      <p class="mt-6 text-center text-xs text-(--text-secondary)">
        {{ t('spacePublic.protectedBy') }}
        <a
          href="https://www.cloudflare.com/products/turnstile/"
          target="_blank"
          rel="noopener noreferrer"
          class="text-primary hover:underline"
          >Cloudflare Turnstile</a
        >
      </p>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppIcon from '@/components/ui/AppIcon.vue';
import TurnstileChallenge from '@/components/common/TurnstileChallenge.vue';

const props = defineProps({
  siteKey: { type: String, required: true },
  onVerified: { type: Function, required: true },
});

const { t } = useI18n();
const challengeRef = ref(null);
const error = ref('');
const verifying = ref(false);

const handleCallback = async (token) => {
  if (verifying.value) return;
  verifying.value = true;
  error.value = '';

  try {
    await props.onVerified(token);
  } catch (err) {
    error.value = err?.message || t('spacePublic.verifyFailed');
    challengeRef.value?.reset?.();
  } finally {
    verifying.value = false;
  }
};

const handleExpired = () => {
  error.value = t('spacePublic.verifyFailed');
};

const handleWidgetError = (msg) => {
  error.value = msg || t('spacePublic.verifyFailed');
};
</script>
