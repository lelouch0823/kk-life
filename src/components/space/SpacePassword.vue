<template>
  <div class="flex min-h-dvh items-center justify-center px-4">
    <div class="w-full max-w-sm">
      <div class="border-border bg-surface rounded-2xl border p-8 shadow-lg">
        <div class="mb-6 text-center">
          <div
            class="mx-auto mb-4 flex size-14 items-center justify-center rounded-full bg-(--bg-muted)"
          >
            <AppIcon name="lock-closed" class="text-secondary size-7" />
          </div>

          <h2 class="text-xl font-semibold text-(--text-main)">{{ t('gallery.passwordRequired') }}</h2>
          <p class="text-secondary mt-1 text-sm">{{ t('spacePublic.passwordProtected') }}</p>
        </div>
        <form @submit.prevent="handleSubmit">
          <AppInput
            v-model="password"
            type="password"
            size="lg"
            class="mb-4"
            :disabled="loading"
            :placeholder="t('gallery.enterPassword')"
            :aria-label="t('gallery.enterPassword')"
            autocomplete="current-password"
            @update:model-value="localError = ''"
          />
          <AppButton
            type="submit"
            variant="primary"
            size="lg"
            block
            :loading="loading"
            :disabled="loading"
          >
            {{ t('gallery.confirm') }}
          </AppButton>
        </form>
        <p v-if="displayError" role="alert" class="text-danger mt-4 text-center text-sm">
          {{ displayError }}
        </p>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';

const props = defineProps({
  error: { type: String, default: '' },
  onSubmit: { type: Function, default: () => {} },
  loading: { type: Boolean, default: false },
});

const { t } = useI18n();
const password = ref('');
const localError = ref('');

const displayError = computed(() => localError.value || props.error);

const handleSubmit = () => {
  if (props.loading) return;
  if (!password.value) {
    localError.value = t('gallery.enterPasswordFirst');
    return;
  }
  localError.value = '';
  props.onSubmit(password.value);
};
</script>
