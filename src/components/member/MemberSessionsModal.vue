<template>
  <Modal
    :model-value="modelValue"
    :title="member ? `${member.name} · ${t('member.sessionsTitle', '在线设备管理')}` : t('member.sessionsTitle', '在线设备管理')"
    size="md"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <div class="space-y-4">
      <div
        v-if="loading"
        class="flex items-center justify-center py-8 text-sm text-(--text-muted)"
      >
        <AppIcon name="spinner" class="mr-2 size-4 animate-spin" />
        {{ t('common.loading', '加载中...') }}
      </div>

      <div
        v-else-if="sessions.length === 0"
        class="rounded-xl border border-dashed border-(--border-color) py-8 text-center text-sm text-(--text-muted)"
      >
        {{ t('member.sessionsEmpty', '当前没有活跃的登录设备') }}
      </div>

      <div
        v-else
        class="divide-y divide-(--border-color) overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-card)"
      >
        <div
          v-for="session in sessions"
          :key="session.id"
          class="flex items-center justify-between gap-3 px-4 py-3"
        >
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="truncate text-sm font-medium text-(--text-main)">
                {{ session.deviceLabel || t('auth.unknownDevice', '未知设备') }}
              </span>
              <span
                v-if="session.isCurrent"
                class="inline-flex items-center rounded-full bg-(--color-success-bg) px-2 py-0.5 text-[11px] font-medium text-(--color-success-text)"
              >
                {{ t('auth.currentDevice', '当前设备') }}
              </span>
            </div>
            <div class="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-(--text-muted)">
              <span v-if="session.ipAddress">IP: {{ session.ipAddress }}</span>
              <span>{{ formatTime(session.lastUsedAt || session.createdAt) }}</span>
            </div>
          </div>

          <AppButton
            v-if="canManage"
            variant="ghost"
            size="sm"
            class="shrink-0 text-(--color-danger-text) hover:bg-(--color-danger-bg)"
            :loading="revokingId === session.id"
            :disabled="revokingId !== ''"
            @click="$emit('revoke', session.id)"
          >
            {{ t('auth.kickDevice', '下线') }}
          </AppButton>
        </div>
      </div>

      <div class="flex items-center justify-between border-t border-(--border-color) pt-3">
        <AppButton
          v-if="canManage && allowForceLogout && sessions.length > 0"
          variant="danger"
          size="sm"
          :loading="forcingAll"
          :disabled="forcingAll"
          @click="$emit('force-logout')"
        >
          {{ t('member.actionForceLogout', '强制全部下线') }}
        </AppButton>
        <span v-else />
        <AppButton variant="ghost" size="sm" @click="$emit('update:modelValue', false)">
          {{ t('common.close', '关闭') }}
        </AppButton>
      </div>
    </div>
  </Modal>
</template>

<script setup>
import { useI18n } from '@/composables/useI18n';
import { formatDate } from '@/utils/formatters';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

defineProps({
  modelValue: { type: Boolean, default: false },
  member: { type: Object, default: null },
  sessions: { type: Array, default: () => [] },
  loading: { type: Boolean, default: false },
  canManage: { type: Boolean, default: false },
  allowForceLogout: { type: Boolean, default: true },
  revokingId: { type: String, default: '' },
  forcingAll: { type: Boolean, default: false },
});

defineEmits(['update:modelValue', 'revoke', 'force-logout']);

const { t } = useI18n();

const formatTime = (ts) => formatDate(ts);
</script>
