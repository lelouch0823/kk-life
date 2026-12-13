<template>
  <div v-if="!hasError" :key="retryNonce" class="contents">
    <slot></slot>
  </div>

  <div v-else data-testid="error-fallback">
    <AsyncStatePanel
      state="error"
      :title="t('common.loadFailed')"
      :description="safeDescription"
      :error="safeDescription"
      @retry="recover"
    >
      <template #actions>
        <AppButton
          variant="outline"
          data-testid="back-action"
          :text="backText || t('common.back', '返回')"
          @click="handleBack"
        />
      </template>
    </AsyncStatePanel>

    <!-- 技术报错折叠收纳：默认不向业务用户裸露底层 JS 堆栈文本，便于排障时按需展开 -->
    <details
      v-if="technicalDetail"
      class="mx-auto mt-3 max-w-lg rounded-xl border border-(--border-color) bg-(--bg-card) px-4 py-2.5 text-xs text-(--text-muted)"
    >
      <summary class="cursor-pointer font-medium text-(--text-secondary) select-none">
        {{ t('common.errorDetails', '错误详情') }}
      </summary>
      <pre class="mt-2 overflow-x-auto font-mono text-[11px] whitespace-pre-wrap text-(--text-secondary)">{{
        technicalDetail
      }}</pre>
    </details>
  </div>
</template>

<script setup>
import { computed, ref, onErrorCaptured, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import AppButton from '@/components/ui/AppButton.vue';

const props = defineProps({
  resetKey: { type: [String, Number], default: '' },
  backText: { type: String, default: '' },
});

const emit = defineEmits(['recover', 'error', 'back']);
const { t } = useI18n();

const hasError = ref(false);
const technicalDetail = ref('');
const retryNonce = ref(0);

const safeDescription = computed(() =>
  t('common.renderErrorFallback', '页面加载遇到异常，请点击重试或返回上级页面。')
);

const reset = () => {
  hasError.value = false;
  technicalDetail.value = '';
};

// 递增 retryNonce 强制 Vue 销毁并全新重建崩溃子树，避免假恢复死循环
const recover = () => {
  retryNonce.value += 1;
  reset();
  emit('recover');
};

const handleBack = () => {
  retryNonce.value += 1;
  reset();
  emit('back');
};

onErrorCaptured((err, instance, info) => {
  hasError.value = true;
  technicalDetail.value = err instanceof Error ? err.message : String(err || '');
  // 主动记录错误日志，杜绝返回 false 拦截冒泡后形成生产线上错误黑洞
  console.error('[AppErrorBoundary] Captured render error:', {
    info,
    component: instance?.$options?.name || instance?.$options?.__name || 'unknown',
    error: err,
  });
  emit('error', err);
  return false;
});

watch(
  () => props.resetKey,
  () => {
    if (hasError.value) {
      retryNonce.value += 1;
    }
    reset();
  }
);

defineExpose({
  recover,
  reset,
});
</script>
