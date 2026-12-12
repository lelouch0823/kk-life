<template>
  <div
    v-if="chunkRecoveryNeeded"
    class="fixed right-4 left-4 z-[100] max-w-sm rounded-2xl border border-(--border-color) bg-(--bg-card) p-4 shadow-lg sm:left-auto"
    style="bottom: var(--pwa-prompt-bottom, 1rem)"
    role="alert"
  >
    <div class="flex items-start gap-4">
      <div class="flex-shrink-0">
        <AppIcon name="arrow-path" class="size-6 text-primary" />
      </div>
      <div class="flex-1">
        <h3 class="text-primary text-sm font-medium">
          {{ t('pwa.newContent') }}
        </h3>
        <p class="text-secondary mt-1 text-sm">
          {{ t('pwa.newContentDesc') }}
        </p>
        <div class="mt-3 flex gap-3">
          <AppButton size="sm" :text="t('pwa.reload')" @click="triggerManualReload" />
          <AppButton
            variant="secondary"
            size="sm"
            :text="t('pwa.close')"
            @click="dismissRecoveryPrompt"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { useI18n } from '@/composables/useI18n';
import { useChunkRecovery } from '@/utils/chunk-recovery';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const { t } = useI18n();
const { chunkRecoveryNeeded, triggerManualReload, dismissRecoveryPrompt } = useChunkRecovery();
</script>
