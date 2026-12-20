<template>
  <div class="space-y-2">
    <label v-if="label" :for="inputId" class="block text-sm font-medium text-(--text-secondary)">
      {{ label }}
    </label>

    <!-- 已配置密钥且处于保留态：显式状态卡 + 更换/清除入口，绝不在可编辑框中回显掩码 -->
    <div
      v-if="hasSecret && mode === 'keep'"
      data-testid="secret-field-keep"
      class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--border-color) bg-(--bg-muted) px-3.5 py-2.5"
    >
      <div class="flex min-w-0 items-center gap-2 text-xs text-(--text-main)">
        <AppIcon name="shield-check" class="text-success size-4 shrink-0" />
        <span class="truncate font-medium">
          {{ t('settings.secret.configuredKept', '已配置密钥（保留当前值不变）') }}
        </span>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        <AppButton
          type="button"
          variant="white"
          size="sm"
          :disabled="disabled"
          data-testid="secret-field-replace-btn"
          @click="enterReplaceMode"
        >
          {{ t('settings.secret.change', '更换') }}
        </AppButton>
        <AppButton
          v-if="allowClear"
          type="button"
          variant="ghost"
          size="sm"
          class="text-danger hover:bg-danger/10 hover:text-danger"
          :disabled="disabled"
          data-testid="secret-field-clear-btn"
          @click="enterClearMode"
        >
          {{ t('settings.secret.clear', '清除') }}
        </AppButton>
      </div>
    </div>

    <!-- 计划清除态 -->
    <div
      v-else-if="hasSecret && mode === 'clear'"
      data-testid="secret-field-clear"
      class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/30 bg-(--color-danger-bg) px-3.5 py-2.5"
    >
      <div class="flex min-w-0 items-center gap-2 text-xs text-(--color-danger-text)">
        <AppIcon name="exclamation-triangle" class="size-4 shrink-0" />
        <span>{{ t('settings.secret.willClearOnSave', '保存后将清除已存储的密钥') }}</span>
      </div>
      <AppButton
        type="button"
        variant="white"
        size="sm"
        :disabled="disabled"
        data-testid="secret-field-cancel-clear-btn"
        @click="revertToKeep"
      >
        {{ t('common.cancel', '取消') }}
      </AppButton>
    </div>

    <!-- 新增或更换态：仅对本次新输入的明文开放显隐切换 -->
    <div v-else class="space-y-2">
      <div class="relative flex items-center gap-2">
        <div class="relative min-w-0 flex-1">
          <AppInput
            :id="inputId"
            :model-value="modelValue"
            :type="showSecret ? 'text' : 'password'"
            :placeholder="placeholder"
            :disabled="disabled"
            autocomplete="new-password"
            class="pr-10"
            @update:model-value="$emit('update:modelValue', $event)"
          />
          <AppButton
            type="button"
            variant="ghost"
            size="sm"
            :aria-label="showSecret ? t('common.hide', '隐藏') : t('common.show', '显示')"
            :aria-pressed="showSecret"
            :disabled="disabled"
            class="absolute top-1.5 right-2 !h-7 !w-7 !px-0"
            @click="showSecret = !showSecret"
          >
            <template #icon-left>
              <AppIcon :name="showSecret ? 'eye-slash' : 'eye'" class="size-4" />
            </template>
          </AppButton>
        </div>
        <AppButton
          v-if="hasSecret"
          type="button"
          variant="secondary"
          size="sm"
          :disabled="disabled"
          data-testid="secret-field-cancel-replace-btn"
          @click="revertToKeep"
        >
          {{ t('common.cancel', '取消') }}
        </AppButton>
      </div>
    </div>

    <!-- 域名变更提示：切到不同 API Origin 时提醒重新输入密钥 -->
    <div
      v-if="originChangedWarning && hasSecret && mode === 'keep'"
      role="alert"
      data-testid="secret-field-origin-warning"
      class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/30 bg-(--color-warning-bg) px-3.5 py-2.5 text-xs text-(--color-warning-text)"
    >
      <div class="flex min-w-0 flex-1 items-start gap-2">
        <AppIcon name="exclamation-triangle" class="mt-0.5 size-4 shrink-0" />
        <span>{{ originChangedWarning }}</span>
      </div>
      <AppButton
        type="button"
        variant="white"
        size="sm"
        :disabled="disabled"
        @click="enterReplaceMode"
      >
        {{ t('settings.secret.reenterKey', '输入新密钥') }}
      </AppButton>
    </div>

    <p v-if="description" class="text-secondary text-xs">{{ description }}</p>
  </div>
</template>

<script setup>
import { ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';

defineProps({
  modelValue: {
    type: String,
    default: '',
  },
  mode: {
    type: String,
    default: 'replace', // 'keep' | 'replace' | 'clear'
  },
  hasSecret: {
    type: Boolean,
    default: false,
  },
  allowClear: {
    type: Boolean,
    default: true,
  },
  label: {
    type: String,
    default: '',
  },
  placeholder: {
    type: String,
    default: '',
  },
  description: {
    type: String,
    default: '',
  },
  disabled: {
    type: Boolean,
    default: false,
  },
  originChangedWarning: {
    type: String,
    default: '',
  },
});

const emit = defineEmits(['update:modelValue', 'update:mode']);

const { t } = useI18n();
const showSecret = ref(false);
const inputId = `secret-field-${Math.random().toString(36).slice(2, 8)}`;

const enterReplaceMode = () => {
  showSecret.value = false;
  emit('update:modelValue', '');
  emit('update:mode', 'replace');
};

const enterClearMode = () => {
  showSecret.value = false;
  emit('update:modelValue', '');
  emit('update:mode', 'clear');
};

const revertToKeep = () => {
  showSecret.value = false;
  emit('update:modelValue', '');
  emit('update:mode', 'keep');
};
</script>
