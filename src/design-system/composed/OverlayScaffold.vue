<template>
  <Modal
    :model-value="modelValue"
    :size="size"
    :placement="placement"
    :theme-class="themeClass"
    :z-index="zIndex"
    :auto-focus="autoFocus"
    :closable="closable"
    :close-on-backdrop="closeOnBackdrop"
    :labelled-by="resolvedLabelledBy"
    :described-by="resolvedDescribedBy"
    :aria-label="resolvedAriaLabel"
    body-flex
    body-class="!p-0"
    @update:model-value="emit('update:modelValue', $event)"
    @close="emit('close')"
  >
    <div
      data-overlay-scaffold
      :data-overlay-layout="layout"
      :data-overlay-placement="placement"
      class="flex min-h-0 flex-1 flex-col"
    >
      <header
        v-if="showHeader"
        data-overlay-header
        class="flex shrink-0 flex-col gap-4 border-b border-(--border-color) px-5 py-4 sm:px-6 sm:py-5"
        :class="headerClass"
      >
        <div class="flex items-start justify-between gap-4">
          <div class="min-w-0 flex-1">
            <slot name="header" :title-id="overlayTitleId" :desc-id="overlayDescId">
              <p
                v-if="eyebrow"
                class="text-xs font-semibold tracking-[0.14em] text-(--text-muted) uppercase"
              >
                {{ eyebrow }}
              </p>
              <h2 :id="overlayTitleId" class="text-xl font-semibold text-(--text-main)">
                {{ title }}
              </h2>
              <p
                v-if="description"
                :id="overlayDescId"
                class="mt-1 text-sm leading-6 text-(--text-secondary)"
              >
                {{ description }}
              </p>
            </slot>
          </div>
          <div
            v-if="$slots.headerActions || showBuiltinClose"
            data-overlay-header-actions
            class="flex shrink-0 items-center gap-2"
          >
            <slot name="headerActions" />
            <Tooltip v-if="showBuiltinClose" :content="t('common.close', '关闭')">
              <button
                type="button"
                data-overlay-close
                :aria-label="t('common.close', '关闭')"
                class="-mr-2 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-(--text-muted) transition-colors hover:bg-(--bg-hover) hover:text-(--text-main) focus-visible:ring-2 focus-visible:ring-(--color-focus-ring,var(--color-primary)) focus:outline-none"
                @click="handleClose"
              >
                <AppIcon name="x-mark" class="size-5" />
              </button>
            </Tooltip>
          </div>
        </div>
      </header>

      <div
        data-overlay-body
        class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 sm:px-6 sm:py-5"
        :class="[
          placement === 'bottom-sheet' && !$slots.footer
            ? 'pb-[max(1rem,env(safe-area-inset-bottom))] sm:pb-5'
            : '',
          bodyClass,
        ]"
      >
        <slot />
      </div>

      <footer
        v-if="$slots.footer"
        data-overlay-footer
        class="flex shrink-0 flex-wrap items-center justify-end gap-2.5 border-t border-(--border-color) bg-(--bg-muted)/45 px-5 py-3.5 sm:gap-3 sm:px-6 sm:py-4"
        :class="[
          placement === 'bottom-sheet' ? 'pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:pb-4' : '',
          footerClass,
        ]"
      >
        <slot name="footer" />
      </footer>
    </div>
  </Modal>
</template>

<script setup>
import { computed, useId, useSlots } from 'vue';
import Modal from '@/components/ui/Modal.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Tooltip from '@/components/ui/Tooltip.vue';
import { useI18n } from '@/composables/useI18n';

const props = defineProps({
  modelValue: {
    type: Boolean,
    default: false,
  },
  title: {
    type: String,
    default: '',
  },
  description: {
    type: String,
    default: '',
  },
  eyebrow: {
    type: String,
    default: '',
  },
  size: {
    type: String,
    default: '3xl',
  },
  layout: {
    type: String,
    default: 'dialog',
  },
  placement: {
    type: String,
    default: 'center',
  },
  themeClass: {
    type: String,
    default: '',
  },
  zIndex: {
    type: [Number, String],
    default: null,
  },
  autoFocus: {
    type: String,
    default: 'first',
  },
  ariaLabel: {
    type: String,
    default: '',
  },
  labelledBy: {
    type: String,
    default: '',
  },
  describedBy: {
    type: String,
    default: '',
  },
  headerClass: {
    type: String,
    default: '',
  },
  bodyClass: {
    type: String,
    default: '',
  },
  footerClass: {
    type: String,
    default: '',
  },
  hideHeader: {
    type: Boolean,
    default: false,
  },
  closable: {
    type: Boolean,
    default: true,
  },
  closeOnBackdrop: {
    type: Boolean,
    default: true,
  },
  /** 显式控制是否显示内置关闭按钮；未指定时在 closable=true 且 headerActions 未自绘关闭钮时自动显示 */
  showCloseButton: {
    type: Boolean,
    default: undefined,
  },
});

const emit = defineEmits(['update:modelValue', 'close']);
const { t } = useI18n();
const slots = useSlots();

const overlayTitleId = useId();
const overlayDescId = useId();

const showHeader = computed(() => {
  if (props.hideHeader) return false;
  return Boolean(
    props.title ||
      props.description ||
      props.eyebrow ||
      slots.header ||
      slots.headerActions ||
      showBuiltinClose.value
  );
});

const resolvedLabelledBy = computed(() => {
  if (props.labelledBy) return props.labelledBy;
  if (props.hideHeader) return '';
  if (slots.header) return overlayTitleId;
  return props.title ? overlayTitleId : '';
});

const resolvedDescribedBy = computed(() => {
  if (props.describedBy) return props.describedBy;
  if (props.hideHeader || slots.header) return '';
  return props.description ? overlayDescId : '';
});

const resolvedAriaLabel = computed(() => {
  if (resolvedLabelledBy.value) return '';
  return props.ariaLabel || props.title || '';
});

const hasCustomCloseInHeaderActions = computed(() => {
  if (!slots.headerActions) return false;
  const vnodes = slots.headerActions();
  const stack = Array.isArray(vnodes) ? [...vnodes] : [];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    const ariaLabel = String(node.props?.['aria-label'] || node.props?.ariaLabel || '');
    const iconName = String(node.props?.name || '');
    if (
      iconName === 'x-mark' ||
      ariaLabel === t('common.close') ||
      ariaLabel.toLowerCase().includes('close') ||
      ariaLabel.includes('关闭')
    ) {
      return true;
    }
    if (Array.isArray(node.children)) {
      stack.push(...node.children);
    } else if (node.children && typeof node.children === 'object') {
      for (const slotFn of Object.values(node.children)) {
        if (typeof slotFn === 'function') {
          try {
            const sub = slotFn();
            if (Array.isArray(sub)) stack.push(...sub);
          } catch {
            // ignore non-invocable slot helpers
          }
        }
      }
    }
  }
  return false;
});

const showBuiltinClose = computed(() => {
  if (!props.closable) return false;
  if (props.showCloseButton !== undefined) return props.showCloseButton;
  return !hasCustomCloseInHeaderActions.value;
});

const handleClose = () => {
  emit('update:modelValue', false);
  emit('close');
};
</script>
