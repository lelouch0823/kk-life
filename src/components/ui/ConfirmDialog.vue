<template>
  <Modal
    :model-value="modelValue"
    size="sm"
    :closable="!loading"
    :close-on-backdrop="!loading"
    :labelled-by="titleId"
    :described-by="messageId"
    :theme-class="themeClass"
    body-class="!p-0"
    @update:model-value="handleModalUpdate"
  >
    <div class="w-full overflow-hidden">
      <!-- 图标/背景装饰（统一消费 tone-contract.ts，保证亮暗双模 WCAG AA 对比度） -->
      <div
        :class="['relative flex h-20 items-center justify-center overflow-hidden', toneClasses.surface]"
      >
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-0 scale-150 rotate-12 opacity-15 blur-2xl"
          :class="toneClasses.dot"
        />

        <div
          :class="[
            'relative z-10 flex size-12 items-center justify-center rounded-full',
            toneClasses.iconSurface,
          ]"
        >
          <AppIcon v-if="resolvedTone === 'success'" name="check" class="size-6" />
          <AppIcon v-else-if="resolvedTone === 'danger'" name="exclamation-triangle" class="size-6" />
          <AppIcon v-else-if="resolvedTone === 'warning'" name="exclamation-circle" class="size-6" />
          <AppIcon v-else name="information-circle" class="size-6" />
        </div>
      </div>

      <!-- 内容 -->
      <div class="px-6 pt-4 pb-2 text-center">
        <h3 :id="titleId" class="mb-1.5 text-base font-semibold text-(--text-main)">
          {{ title || t('common.confirmTitle') }}
        </h3>
        <p :id="messageId" class="text-sm leading-relaxed text-(--text-secondary)">
          <slot>{{ message || t('common.confirmMessageDefault') }}</slot>
        </p>

        <!-- Input verification（通过 AppInput :label 正确绑定 <label for> 无障碍名称） -->
        <div v-if="showInput" class="mt-4 text-left">
          <AppInput
            ref="inputField"
            v-model="inputValue"
            :label="inputLabel"
            :type="inputType"
            :placeholder="inputPlaceholder"
            :required="inputRequired"
            @keyup.enter="!isConfirmDisabled && handleConfirm()"
          />
        </div>
      </div>

      <!-- 操作按钮 -->
      <div class="flex justify-end gap-3 px-6 pt-2 pb-5">
        <AppButton
          variant="secondary"
          :text="cancelText || t('common.cancel')"
          :disabled="loading"
          @click="handleCancel"
        />
        <AppButton
          :variant="confirmButtonVariant"
          :text="confirmText || t('common.confirm')"
          :loading="loading"
          :disabled="isConfirmDisabled"
          @click="handleConfirm"
        />
      </div>
    </div>
  </Modal>
</template>

<script setup>
import { ref, computed, watch, nextTick, useId, useTemplateRef } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { getToneClasses, normalizeTone } from '@/design-system/toneContract';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const { t } = useI18n();
const inputValue = ref('');
const inputField = useTemplateRef('inputField');
const titleId = useId();
const messageId = useId();

const props = defineProps({
  modelValue: Boolean,
  title: { type: String, default: '' },
  message: { type: String, default: '' },
  confirmText: { type: String, default: '' },
  cancelText: { type: String, default: '' },
  type: {
    type: String, // 'primary' | 'danger' | 'warning' | 'success' | 'info'
    default: 'primary',
  },
  loading: {
    type: Boolean,
    default: false,
  },
  // Input verification
  showInput: Boolean,
  inputPlaceholder: { type: String, default: '' },
  inputLabel: { type: String, default: '' },
  inputType: {
    type: String,
    default: 'text',
  },
  verifyText: { type: String, default: '' },
  inputRequired: Boolean,
  /** 透传至 Modal 的主题类（如 sales-editorial-theme） */
  themeClass: { type: String, default: '' },
});

const emit = defineEmits(['update:modelValue', 'confirm', 'cancel']);

const resolvedTone = computed(() => {
  const known = ['primary', 'danger', 'warning', 'success', 'info'];
  return known.includes(props.type) ? normalizeTone(props.type) : 'primary';
});

const toneClasses = computed(() => getToneClasses(resolvedTone.value));

const isConfirmDisabled = computed(() => {
  if (props.loading) return true;
  if (props.showInput) {
    if (props.verifyText && inputValue.value !== props.verifyText) return true;
    if (props.inputRequired && !inputValue.value.trim()) return true;
  }
  return false;
});

// 明确主操作视觉层级：danger 用 danger，其余（含 warning）统一用 primary，避免确认按钮弱于取消按钮
const confirmButtonVariant = computed(() => {
  if (resolvedTone.value === 'danger') return 'danger';
  return 'primary';
});

const handleCancel = () => {
  if (props.loading) return;
  emit('update:modelValue', false);
  emit('cancel');
};

const handleConfirm = () => {
  if (isConfirmDisabled.value) return;
  emit('confirm', inputValue.value);
};

const handleModalUpdate = (val) => {
  if (!val) handleCancel();
};

watch(
  () => props.modelValue,
  (val) => {
    if (val) {
      inputValue.value = '';
      if (props.showInput) {
        nextTick(() => inputField.value?.focus?.());
      }
    }
  },
  { immediate: true }
);
</script>
