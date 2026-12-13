<template>
  <div
    class="rounded-2xl border border-(--border-color) bg-(--bg-card)"
    :class="{ 'opacity-70': disabled }"
  >
    <!-- 卡片头部 -->
    <div class="flex items-center gap-3 border-b border-(--border-color) px-5 py-4">
      <div class="bg-primary/10 flex size-9 items-center justify-center rounded-lg">
        <AppIcon name="users" class="text-primary size-4.5" />
      </div>
      <div class="flex-1">
        <h3 class="text-sm font-semibold text-(--text-main)">
          {{ t('spaceManager.shareSettings') }}
        </h3>
        <p class="text-xs text-(--text-secondary)">{{ shareModeDescription }}</p>
      </div>
    </div>

    <!-- 分享模式选择器 -->
    <div class="p-5">
      <div
        role="radiogroup"
        :aria-label="t('spaceManager.shareMode.label')"
        :aria-disabled="disabled || undefined"
        class="grid grid-cols-3 gap-2"
      >
        <AppCard
          v-for="mode in shareModes"
          :key="mode.value"
          role="radio"
          :tabindex="disabled ? -1 : modelValue === mode.value ? 0 : -1"
          :aria-checked="modelValue === mode.value"
          :aria-disabled="disabled || undefined"
          :clickable="!disabled"
          :selected="modelValue === mode.value"
          padding="p-3"
          class="group relative flex flex-col items-center gap-2 text-center duration-200 focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
          :class="{ 'cursor-not-allowed': disabled }"
          @click="updateShareMode(mode.value)"
          @keydown.enter.prevent="updateShareMode(mode.value)"
          @keydown.space.prevent="updateShareMode(mode.value)"
          @keydown.arrow-right.prevent="stepMode(1)"
          @keydown.arrow-down.prevent="stepMode(1)"
          @keydown.arrow-left.prevent="stepMode(-1)"
          @keydown.arrow-up.prevent="stepMode(-1)"
        >
          <!-- 选中指示器 -->
          <span
            v-if="modelValue === mode.value"
            class="bg-primary absolute -top-1 -right-1 flex size-4 items-center justify-center rounded-full text-(--text-inverse)"
          >
            <AppIcon name="check" class="size-2.5" stroke-width="4" />
          </span>
          <div
            class="flex size-9 items-center justify-center rounded-lg transition-colors"
            :class="
              modelValue === mode.value
                ? 'bg-primary/10 text-primary'
                : 'bg-(--bg-muted) text-(--text-secondary) group-hover:text-(--text-main)'
            "
          >
            <component :is="mode.iconComponent" class="size-4.5" />
          </div>
          <span
            class="text-xs font-medium transition-colors"
            :class="modelValue === mode.value ? 'text-primary' : 'text-(--text-main)'"
          >
            {{ mode.label }}
          </span>
        </AppCard>
      </div>

      <!-- 选择销售员 (仅 selected 模式，不加 overflow-hidden 以避免下拉选择器被裁剪) -->
      <div v-if="modelValue === 'selected'" class="mt-4">
        <SalespersonPicker
          :model-value="selectedSalespersons"
          :disabled="disabled"
          :label="t('spaceManager.selectSalespersons')"
          :placeholder="t('spaceManager.selectSalespersonsPlaceholder')"
          @update:model-value="updateSalespersons"
        />
      </div>

      <slot name="footer" />
    </div>
  </div>
</template>

<script setup>
import { computed, h } from 'vue';
import { useI18n } from '@/composables/useI18n';
import SalespersonPicker from '@/components/SalespersonPicker.vue';
import AppCard from '@/components/ui/AppCard.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  modelValue: {
    type: String,
    default: 'none',
  },
  selectedSalespersons: {
    type: Array,
    default: () => [],
  },
  disabled: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits(['update:modelValue', 'update:selectedSalespersons']);

const { t } = useI18n();

const LockIcon = (_, { attrs }) => h(AppIcon, { name: 'lock-closed', ...attrs });
const UsersIcon = (_, { attrs }) => h(AppIcon, { name: 'users', ...attrs });
const GlobeIcon = (_, { attrs }) => h(AppIcon, { name: 'globe-alt', ...attrs });

const shareModes = computed(() => [
  { value: 'none', label: t('spaceManager.shareMode.none'), iconComponent: LockIcon },
  { value: 'selected', label: t('spaceManager.shareMode.selected'), iconComponent: UsersIcon },
  { value: 'all', label: t('spaceManager.shareMode.all'), iconComponent: GlobeIcon },
]);

const shareModeDescription = computed(() => {
  switch (props.modelValue) {
    case 'none':
      return t('spaceManager.shareMode.noneDesc');
    case 'selected':
      return t('spaceManager.shareMode.selectedDesc');
    case 'all':
      return t('spaceManager.shareMode.allDesc');
    default:
      return '';
  }
});

const updateShareMode = (mode) => {
  if (props.disabled) return;
  emit('update:modelValue', mode);
};

const stepMode = (delta) => {
  if (props.disabled) return;
  const values = shareModes.value.map((m) => m.value);
  const idx = values.indexOf(props.modelValue);
  const next = values[(Math.max(0, idx) + delta + values.length) % values.length];
  emit('update:modelValue', next);
};

const updateSalespersons = (ids) => {
  if (props.disabled) return;
  emit('update:selectedSalespersons', ids);
};
</script>
