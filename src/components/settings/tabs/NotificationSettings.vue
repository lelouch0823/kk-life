<template>
  <div class="space-y-6">
    <!-- 加载失败闸门横幅 -->
    <div
      v-if="loadStatus === 'error'"
      role="alert"
      data-testid="settings-load-error-banner"
      class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-(--color-danger-bg) px-4 py-3 text-sm text-(--color-danger-text)"
    >
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <AppIcon name="exclamation-triangle" class="size-4 shrink-0" />
        <span>{{
          t(
            'settings.notifications.loadFailedSaveDisabled',
            '配置加载失败，保存已被禁用以防止覆盖服务端配置'
          )
        }}</span>
      </div>
      <AppButton type="button" variant="white" size="sm" @click="reload">
        {{ t('common.retry', '重试') }}
      </AppButton>
    </div>

    <SettingsSection
      :title="t('settings.notifications.title', '通知渠道')"
      :description="
        t(
          'settings.notifications.description',
          '配置企业微信、钉钉等 webhook 通知渠道，系统事件将自动推送到已启用的渠道。'
        )
      "
      icon="bell"
    >
      <div class="space-y-4">
        <!-- 企业微信 -->
        <AppCard padding="p-4">
          <div class="space-y-3">
            <div class="flex items-center justify-between gap-3">
              <div class="flex min-w-0 flex-1 items-center gap-3">
                <div
                  class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-(--color-success-bg) text-success"
                >
                  <AppIcon name="chat-bubble-left-right" class="size-5" />
                </div>
                <div class="min-w-0">
                  <p class="text-sm font-medium text-(--text-main)">
                    {{ t('settings.notifications.wechatWork', '企业微信') }}
                  </p>
                  <p class="text-xs text-(--text-secondary)">
                    {{
                      t(
                        'settings.notifications.wechatWorkDesc',
                        '通过企业微信群机器人 Webhook 推送通知'
                      )
                    }}
                  </p>
                </div>
              </div>
              <label class="relative inline-flex shrink-0 cursor-pointer items-center">
                <input
                  v-model="channels.wechat_work.enabled"
                  type="checkbox"
                  :disabled="!canSave"
                  class="peer sr-only"
                  :aria-label="t('settings.notifications.wechatWork', '企业微信')"
                />
                <div
                  class="peer h-5 w-9 rounded-full bg-(--border-color) transition-colors after:absolute after:top-[2px] after:left-[2px] after:size-4 after:rounded-full after:bg-(--bg-card) after:shadow-sm after:transition-all peer-checked:bg-(--color-primary) peer-checked:after:translate-x-full peer-focus-visible:ring-2 peer-focus-visible:ring-primary/40 peer-disabled:opacity-50"
                />
              </label>
            </div>
            <AppInput
              v-model="channels.wechat_work.url"
              :disabled="!canSave"
              :placeholder="t('settings.notifications.webhookUrlPlaceholder', '输入 Webhook URL')"
              type="url"
            />
          </div>
        </AppCard>

        <!-- 钉钉 -->
        <AppCard padding="p-4">
          <div class="space-y-3">
            <div class="flex items-center justify-between gap-3">
              <div class="flex min-w-0 flex-1 items-center gap-3">
                <div
                  class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-(--color-info-bg) text-info"
                >
                  <AppIcon name="paper-airplane" class="size-5" />
                </div>
                <div class="min-w-0">
                  <p class="text-sm font-medium text-(--text-main)">
                    {{ t('settings.notifications.dingtalk', '钉钉') }}
                  </p>
                  <p class="text-xs text-(--text-secondary)">
                    {{
                      t('settings.notifications.dingtalkDesc', '通过钉钉群机器人 Webhook 推送通知')
                    }}
                  </p>
                </div>
              </div>
              <label class="relative inline-flex shrink-0 cursor-pointer items-center">
                <input
                  v-model="channels.dingtalk.enabled"
                  type="checkbox"
                  :disabled="!canSave"
                  class="peer sr-only"
                  :aria-label="t('settings.notifications.dingtalk', '钉钉')"
                />
                <div
                  class="peer h-5 w-9 rounded-full bg-(--border-color) transition-colors after:absolute after:top-[2px] after:left-[2px] after:size-4 after:rounded-full after:bg-(--bg-card) after:shadow-sm after:transition-all peer-checked:bg-(--color-primary) peer-checked:after:translate-x-full peer-focus-visible:ring-2 peer-focus-visible:ring-primary/40 peer-disabled:opacity-50"
                />
              </label>
            </div>
            <AppInput
              v-model="channels.dingtalk.url"
              :disabled="!canSave"
              :placeholder="t('settings.notifications.webhookUrlPlaceholder', '输入 Webhook URL')"
              type="url"
            />
          </div>
        </AppCard>

        <!-- 飞书 -->
        <AppCard padding="p-4">
          <div class="space-y-3">
            <div class="flex items-center justify-between gap-3">
              <div class="flex min-w-0 flex-1 items-center gap-3">
                <div
                  class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-(--color-primary-bg) text-primary"
                >
                  <AppIcon name="paper-airplane" class="size-5" />
                </div>
                <div class="min-w-0">
                  <p class="text-sm font-medium text-(--text-main)">
                    {{ t('settings.notifications.feishu', '飞书') }}
                  </p>
                  <p class="text-xs text-(--text-secondary)">
                    {{ t('settings.notifications.feishuDesc', '通过飞书群机器人 Webhook 推送通知') }}
                  </p>
                </div>
              </div>
              <label class="relative inline-flex shrink-0 cursor-pointer items-center">
                <input
                  v-model="channels.feishu.enabled"
                  type="checkbox"
                  :disabled="!canSave"
                  class="peer sr-only"
                  :aria-label="t('settings.notifications.feishu', '飞书')"
                />
                <div
                  class="peer h-5 w-9 rounded-full bg-(--border-color) transition-colors after:absolute after:top-[2px] after:left-[2px] after:size-4 after:rounded-full after:bg-(--bg-card) after:shadow-sm after:transition-all peer-checked:bg-(--color-primary) peer-checked:after:translate-x-full peer-focus-visible:ring-2 peer-focus-visible:ring-primary/40 peer-disabled:opacity-50"
                />
              </label>
            </div>
            <AppInput
              v-model="channels.feishu.url"
              :disabled="!canSave"
              :placeholder="t('settings.notifications.webhookUrlPlaceholder', '输入 Webhook URL')"
              type="url"
            />
          </div>
        </AppCard>

        <!-- 通用 Webhook -->
        <AppCard padding="p-4">
          <div class="space-y-3">
            <div class="flex items-center justify-between gap-3">
              <div class="flex min-w-0 flex-1 items-center gap-3">
                <div
                  class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-(--bg-muted) text-(--text-secondary)"
                >
                  <AppIcon name="globe" class="size-5" />
                </div>
                <div class="min-w-0">
                  <p class="text-sm font-medium text-(--text-main)">
                    {{ t('settings.notifications.generic', '通用 Webhook') }}
                  </p>
                  <p class="text-xs text-(--text-secondary)">
                    {{ t('settings.notifications.genericDesc', '发送到自定义 HTTP 端点') }}
                  </p>
                </div>
              </div>
              <label class="relative inline-flex shrink-0 cursor-pointer items-center">
                <input
                  v-model="channels.generic.enabled"
                  type="checkbox"
                  :disabled="!canSave"
                  class="peer sr-only"
                  :aria-label="t('settings.notifications.generic', '自定义 Webhook')"
                />
                <div
                  class="peer h-5 w-9 rounded-full bg-(--border-color) transition-colors after:absolute after:top-[2px] after:left-[2px] after:size-4 after:rounded-full after:bg-(--bg-card) after:shadow-sm after:transition-all peer-checked:bg-(--color-primary) peer-checked:after:translate-x-full peer-focus-visible:ring-2 peer-focus-visible:ring-primary/40 peer-disabled:opacity-50"
                />
              </label>
            </div>
            <AppInput
              v-model="channels.generic.url"
              :disabled="!canSave"
              :placeholder="t('settings.notifications.webhookUrlPlaceholder', '输入 Webhook URL')"
              type="url"
            />
          </div>
        </AppCard>
      </div>
    </SettingsSection>

    <!-- 邮件通知 -->
    <SettingsSection
      :title="t('settings.notifications.emailTitle', '邮件通知')"
      :description="
        t(
          'settings.notifications.emailDesc',
          '配置邮件发送参数，订单状态变更时自动发送邮件通知客户。'
        )
      "
      icon="envelope"
    >
      <div class="space-y-4">
        <AppCard padding="p-4">
          <div class="mb-3 flex items-center justify-between gap-3">
            <div class="flex min-w-0 flex-1 items-center gap-3">
              <div
                class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-(--color-warning-bg) text-warning"
              >
                <AppIcon name="envelope" class="size-5" />
              </div>
              <div class="min-w-0">
                <p class="text-sm font-medium text-(--text-main)">
                  {{ t('settings.notifications.emailEnabled', '启用邮件通知') }}
                </p>
                <p class="text-xs text-(--text-secondary)">
                  {{
                    t(
                      'settings.notifications.emailEnabledDesc',
                      '开启后，订单状态变更时自动发送邮件给客户'
                    )
                  }}
                </p>
              </div>
            </div>
            <label class="relative inline-flex shrink-0 cursor-pointer items-center">
              <input
                v-model="emailConfig.enabled"
                type="checkbox"
                :disabled="!canSave"
                class="peer sr-only"
                :aria-label="t('settings.notifications.emailTitle', '邮件通知')"
              />
              <div
                class="peer h-5 w-9 rounded-full bg-(--border-color) transition-colors after:absolute after:top-[2px] after:left-[2px] after:size-4 after:rounded-full after:bg-(--bg-card) after:shadow-sm after:transition-all peer-checked:bg-(--color-primary) peer-checked:after:translate-x-full peer-focus-visible:ring-2 peer-focus-visible:ring-primary/40 peer-disabled:opacity-50"
              />
            </label>
          </div>
          <div class="space-y-1">
            <label class="text-secondary text-xs font-medium">
              {{ t('settings.notifications.emailFrom', '发件人地址') }}
            </label>
            <AppInput
              v-model="emailConfig.from"
              :disabled="!canSave"
              :placeholder="
                t('settings.notifications.emailFromPlaceholder', '如: noreply@your-domain.com')
              "
              type="email"
            />
          </div>
        </AppCard>
      </div>

      <!-- 统一底部保存栏（覆盖通知渠道与邮件通知全部配置） -->
      <template #footer>
        <div class="flex items-center justify-end gap-3">
          <AppButton
            variant="primary"
            :loading="saving"
            :disabled="!canSave || saving"
            @click="saveSettings"
          >
            {{ saving ? t('settings.saving', '保存中...') : t('settings.save', '保存更改') }}
          </AppButton>
        </div>
      </template>
    </SettingsSection>

    <!-- 事件说明 -->
    <SettingsSection
      :title="t('settings.notifications.eventTypes', '推送事件')"
      :description="
        t(
          'settings.notifications.eventTypesDesc',
          '以下事件发生时，系统会自动推送到已启用的通知渠道。'
        )
      "
      icon="information-circle"
    >
      <div class="space-y-2 text-sm">
        <div class="flex items-center gap-2">
          <span class="inline-block size-2 rounded-full bg-(--color-primary)" />
          <span>{{ t('settings.notifications.eventOrderCreated', '新订单创建') }}</span>
        </div>
        <div class="flex items-center gap-2">
          <span class="inline-block size-2 rounded-full bg-(--color-primary)" />
          <span>{{ t('settings.notifications.eventStatusChanged', '订单状态变更') }}</span>
        </div>
        <div class="flex items-center gap-2">
          <span class="inline-block size-2 rounded-full bg-(--color-primary)" />
          <span>{{ t('settings.notifications.eventComment', '订单新留言') }}</span>
        </div>
        <div class="flex items-center gap-2">
          <span class="inline-block size-2 rounded-full bg-(--color-primary)" />
          <span>{{ t('settings.notifications.eventDelivery', '订单签收确认') }}</span>
        </div>
      </div>
    </SettingsSection>
  </div>
</template>

<script setup>
import { ref, onMounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import { useSettingsBatchSave } from '@/composables/useSettingsBatchSave';
import { useSettingsForm } from '@/composables/useSettingsForm';
import SettingsSection from '@/components/settings/SettingsSection.vue';
import AppCard from '@/components/ui/AppCard.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const { t } = useI18n();
const { authFetch } = useAuth();
const { saving, saveSettings: batchSave } = useSettingsBatchSave();

const channels = ref({
  wechat_work: { url: '', enabled: true },
  dingtalk: { url: '', enabled: true },
  feishu: { url: '', enabled: true },
  generic: { url: '', enabled: true },
});

const emailConfig = ref({
  enabled: false,
  from: '',
});

const { loadStatus, canSave, reload, markClean } = useSettingsForm({
  fallbackError: t('common.loadFailed', '加载失败'),
  load: async () => {
    const response = await authFetch('/api/manage/settings');
    const res = await response.json();
    if (!res?.success || !res.data) {
      throw new Error(res?.error || res?.message || t('common.loadFailed', '加载失败'));
    }

    const notif = res.data.notifications || {};
    for (const key of Object.keys(channels.value)) {
      const upperKey = key.toUpperCase();
      const url = notif[`NOTIFY_WEBHOOK_${upperKey}_URL`] || '';
      const enabled = notif[`NOTIFY_WEBHOOK_${upperKey}_ENABLED`] !== 'false';
      channels.value[key] = { url, enabled };
    }

    const email = res.data.email || {};
    emailConfig.value = {
      enabled: email.EMAIL_ENABLED === 'true',
      from: email.EMAIL_FROM || '',
    };
  },
  getSnapshot: () => JSON.stringify({ channels: channels.value, emailConfig: emailConfig.value }),
});

async function saveSettings() {
  if (!canSave.value) return;
  const settings = [];
  for (const [key, ch] of Object.entries(channels.value)) {
    const upperKey = key.toUpperCase();
    settings.push({
      key: `NOTIFY_WEBHOOK_${upperKey}_URL`,
      value: ch.url,
      category: 'notifications',
    });
    settings.push({
      key: `NOTIFY_WEBHOOK_${upperKey}_ENABLED`,
      value: String(ch.enabled),
      category: 'notifications',
    });
  }

  settings.push({
    key: 'EMAIL_ENABLED',
    value: String(emailConfig.value.enabled),
    category: 'email',
  });
  settings.push({
    key: 'EMAIL_FROM',
    value: emailConfig.value.from,
    category: 'email',
  });

  const result = await batchSave(settings);
  if (result.ok) {
    markClean();
  }
}

onMounted(() => {
  void reload();
});
</script>
