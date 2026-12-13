<template>
  <div class="space-y-2">
    <div class="flex justify-center overflow-x-auto">
      <div
        ref="containerRef"
        class="cf-turnstile"
        :data-theme="turnstileTheme"
      ></div>
    </div>

    <div
      v-if="loadFailed"
      role="alert"
      class="flex items-center justify-between gap-2 rounded-lg border border-(--border-warning) bg-(--color-warning-bg) px-3 py-2 text-xs text-(--color-warning-text)"
    >
      <div class="flex items-center gap-2">
        <AppIcon name="exclamation-triangle" class="size-3.5 shrink-0" />
        <span>{{ failMessage || t('auth.turnstileLoadFailed') }}</span>
      </div>
      <AppButton
        type="button"
        variant="ghost"
        size="sm"
        class="shrink-0 !px-2 !py-1 !text-xs"
        :text="retryLabel || t('auth.turnstileRetry', '重新验证')"
        data-testid="turnstile-retry-btn"
        @click="handleRetry"
      />
    </div>
  </div>
</template>

<script setup>
import { onMounted, ref, toRef, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useTurnstileWidget } from '@/composables/useTurnstileWidget';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  siteKey: { type: String, required: true },
  enabled: { type: Boolean, default: true },
  verifyTimeoutMs: { type: Number, default: 15000 },
  scriptTimeoutMs: { type: Number, default: 12000 },
  failMessage: { type: String, default: '' },
  retryLabel: { type: String, default: '' },
});

const emit = defineEmits(['verified', 'expired', 'error', 'state-change']);

const { t } = useI18n();
const containerRef = ref(null);

const {
  status,
  token,
  loadFailed,
  turnstileTheme,
  isWaiting,
  mount,
  reset,
  retry,
  destroy,
} = useTurnstileWidget({
  containerRef,
  siteKey: toRef(props, 'siteKey'),
  enabled: toRef(props, 'enabled'),
  verifyTimeoutMs: props.verifyTimeoutMs,
  scriptTimeoutMs: props.scriptTimeoutMs,
  onToken: (nextToken) => {
    emit('verified', nextToken);
  },
  onExpired: () => {
    emit('expired');
  },
  onError: (reason) => {
    emit('error', reason);
  },
});

watch(
  [status, token, loadFailed, isWaiting],
  () => {
    emit('state-change', {
      status: status.value,
      token: token.value,
      loadFailed: loadFailed.value,
      isWaiting: isWaiting.value,
    });
  },
  { immediate: true }
);

watch(
  () => [props.enabled, props.siteKey],
  ([enabled, siteKey]) => {
    if (enabled && siteKey) {
      void mount();
    } else {
      destroy();
    }
  }
);

const handleRetry = () => {
  void retry();
};

onMounted(() => {
  if (props.enabled && props.siteKey) {
    void mount();
  }
});

defineExpose({
  reset,
  retry,
  destroy,
});
</script>
