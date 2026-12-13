<template>
  <div class="space-y-6">
    <SettingsSection
      :title="t('settings.printTemplate.title', 'Print Template')"
      :description="
        t(
          'settings.printTemplate.description',
          'Configure company branding and layout for printed documents and PDF exports.'
        )
      "
      icon="document-text"
    >
      <div
        v-if="loadStatus === 'error'"
        role="alert"
        data-testid="settings-load-error-banner"
        class="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-(--color-danger-bg) px-4 py-3 text-sm text-(--color-danger-text)"
      >
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <AppIcon name="exclamation-triangle" class="size-4 shrink-0" />
          <span>{{
            loadError ||
            t(
              'settings.loadFailedBanner',
              '配置加载失败，已禁用保存以防止空值覆盖服务端设置。'
            )
          }}</span>
        </div>
        <AppButton type="button" variant="white" size="sm" @click="reload">
          {{ t('common.retry', '重试') }}
        </AppButton>
      </div>

      <form class="space-y-6" @submit.prevent="saveSettings">
        <AppCard padding="p-4 sm:p-5">
          <div class="space-y-4">
            <!-- 公司名称 -->
            <div class="space-y-1.5">
              <label class="text-primary text-sm font-medium">{{
                t('settings.printTemplate.companyName', 'Company Name')
              }}</label>
              <AppInput
                v-model="form.PRINT_COMPANY_NAME"
                :disabled="!canSave"
                type="text"
                :placeholder="
                  t('settings.printTemplate.companyNamePlaceholder', 'e.g. Acme Studio Ltd.')
                "
              />
              <p class="text-secondary text-xs">
                {{ t('settings.printTemplate.companyNameDesc', 'Displayed in the document header.') }}
              </p>
            </div>

            <!-- 公司 Logo -->
            <div class="space-y-1.5">
              <label class="text-primary text-sm font-medium">{{
                t('settings.printTemplate.companyLogo', 'Logo URL')
              }}</label>
              <AppInput
                v-model="form.PRINT_COMPANY_LOGO"
                :disabled="!canSave"
                type="url"
                placeholder="https://example.com/logo.png"
              />
              <p class="text-secondary text-xs">
                {{
                  t(
                    'settings.printTemplate.companyLogoDesc',
                    'URL of the company logo image. Leave empty to hide.'
                  )
                }}
              </p>
              <div v-if="form.PRINT_COMPANY_LOGO" class="mt-2 flex items-center gap-3">
                <img
                  :src="form.PRINT_COMPANY_LOGO"
                  :alt="form.PRINT_COMPANY_NAME"
                  class="h-12 w-12 rounded border border-(--border-color) object-contain"
                  @error="logoError = true"
                />
                <span v-if="logoError" class="text-xs text-danger">
                  {{ t('settings.printTemplate.logoLoadFailed', 'Failed to load logo image') }}
                </span>
              </div>
            </div>

            <!-- 公司地址 -->
            <div class="space-y-1.5">
              <label class="text-primary text-sm font-medium">{{
                t('settings.printTemplate.companyAddress', 'Address')
              }}</label>
              <AppInput
                v-model="form.PRINT_COMPANY_ADDRESS"
                :disabled="!canSave"
                type="text"
                :placeholder="
                  t('settings.printTemplate.companyAddressPlaceholder', 'e.g. 123 Main St, City')
                "
              />
            </div>

            <!-- 公司电话 -->
            <div class="space-y-1.5">
              <label class="text-primary text-sm font-medium">{{
                t('settings.printTemplate.companyPhone', 'Phone')
              }}</label>
              <AppInput
                v-model="form.PRINT_COMPANY_PHONE"
                :disabled="!canSave"
                type="text"
                :placeholder="
                  t('settings.printTemplate.companyPhonePlaceholder', 'e.g. +86 123-4567-8900')
                "
              />
            </div>

            <!-- 主题色 -->
            <AppColorInput
              v-model="form.PRINT_TEMPLATE_ACCENT_COLOR"
              :disabled="!canSave"
              :label="t('settings.printTemplate.accentColor', 'Accent Color')"
              :hint="
                t(
                  'settings.printTemplate.accentColorDesc',
                  'Used for headers and borders in printed documents.'
                )
              "
            />
          </div>
        </AppCard>

        <!-- 页脚设置 -->
        <AppCard padding="p-4" class="space-y-5">
          <div class="space-y-2">
            <label class="text-primary text-sm font-medium">{{
              t('settings.printTemplate.footerText', 'Footer Text')
            }}</label>
            <AppInput
              v-model="form.PRINT_FOOTER_TEXT"
              :disabled="!canSave"
              type="text"
              :placeholder="
                t(
                  'settings.printTemplate.footerTextPlaceholder',
                  'e.g. Thank you for your business!'
                )
              "
            />
            <p class="text-secondary text-xs">
              {{
                t(
                  'settings.printTemplate.footerTextDesc',
                  'Displayed at the bottom of every printed page.'
                )
              }}
            </p>
          </div>
        </AppCard>

        <!-- 打印纸张预览（强制浅色纸面与深色油墨 token 隔离，暗黑模式下仍可读） -->
        <AppCard padding="p-4">
          <div class="mb-3 flex items-center justify-between">
            <h4 class="text-primary text-sm font-medium">
              {{ t('settings.printTemplate.preview', 'Preview') }}
            </h4>
          </div>
          <div
            class="print-paper-preview max-w-[400px] overflow-hidden rounded border p-4 text-xs shadow-sm"
          >
            <div
              class="flex items-start justify-between border-b-2 pb-2"
              :style="{ borderColor: form.PRINT_TEMPLATE_ACCENT_COLOR }"
            >
              <div class="flex items-center gap-2">
                <img
                  v-if="form.PRINT_COMPANY_LOGO && !logoError"
                  :src="form.PRINT_COMPANY_LOGO"
                  :alt="t('settings.printTemplate.companyLogo', '公司 Logo')"
                  class="h-8 w-8 rounded object-contain"
                  @error="logoError = true"
                />
                <div>
                  <div class="font-bold" :style="{ color: form.PRINT_TEMPLATE_ACCENT_COLOR }">
                    {{ form.PRINT_COMPANY_NAME || 'Company Name' }}
                  </div>
                  <div class="text-xs text-(--text-secondary)">
                    <span v-if="form.PRINT_COMPANY_ADDRESS">{{ form.PRINT_COMPANY_ADDRESS }}</span>
                    <span v-if="form.PRINT_COMPANY_ADDRESS && form.PRINT_COMPANY_PHONE"> · </span>
                    <span v-if="form.PRINT_COMPANY_PHONE">{{ form.PRINT_COMPANY_PHONE }}</span>
                  </div>
                </div>
              </div>
              <div class="text-right text-xs text-(--text-secondary)">#ORDER-001</div>
            </div>
            <div class="mt-2 text-xs text-(--text-main)">
              {{ t('settings.printTemplate.previewContent', 'Document content area...') }}
            </div>
            <div
              v-if="form.PRINT_FOOTER_TEXT"
              class="mt-2 border-t border-(--border-color) pt-1 text-center text-xs text-(--text-muted)"
            >
              {{ form.PRINT_FOOTER_TEXT }}
            </div>
          </div>
        </AppCard>

        <ActionBar class="border-none bg-transparent px-0 py-0 shadow-none">
          <AppButton
            type="submit"
            variant="primary"
            :loading="saving"
            :disabled="!canSave || saving"
            :text="saving ? t('settings.saving', 'Saving...') : t('settings.save', 'Save Changes')"
          >
            <template v-if="!saving" #icon-left>
              <AppIcon name="check-circle" class="size-4" />
            </template>
          </AppButton>
        </ActionBar>
      </form>
    </SettingsSection>
  </div>
</template>

<script setup>
import { onMounted, reactive, ref, watch } from 'vue';
import SettingsSection from '../SettingsSection.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppCard from '@/components/ui/AppCard.vue';
import AppColorInput from '@/components/ui/AppColorInput.vue';
import AppInput from '@/components/ui/AppInput.vue';
import ActionBar from '@/design-system/composed/ActionBar.vue';
import { useI18n } from '@/composables/useI18n';
import { useAuth } from '@/composables/useAuth';
import {
  sanitizePrintAccentColor,
  sanitizePrintLogoUrl,
  usePrintTemplate,
} from '@/composables/usePrintTemplate';
import { useSettingsBatchSave } from '@/composables/useSettingsBatchSave';
import { useSettingsForm } from '@/composables/useSettingsForm';

const { t } = useI18n();
const { authFetch } = useAuth();
const { printTemplateSettings, DEFAULT_SETTINGS } = usePrintTemplate();
const { saving, saveSettings: batchSave } = useSettingsBatchSave(() => {
  Object.assign(printTemplateSettings.value, form);
});
const logoError = ref(false);

const form = reactive({
  PRINT_COMPANY_NAME: DEFAULT_SETTINGS.PRINT_COMPANY_NAME,
  PRINT_COMPANY_LOGO: DEFAULT_SETTINGS.PRINT_COMPANY_LOGO,
  PRINT_COMPANY_ADDRESS: DEFAULT_SETTINGS.PRINT_COMPANY_ADDRESS,
  PRINT_COMPANY_PHONE: DEFAULT_SETTINGS.PRINT_COMPANY_PHONE,
  PRINT_FOOTER_TEXT: DEFAULT_SETTINGS.PRINT_FOOTER_TEXT,
  PRINT_SHOW_QR_CODE: DEFAULT_SETTINGS.PRINT_SHOW_QR_CODE,
  PRINT_TEMPLATE_ACCENT_COLOR: DEFAULT_SETTINGS.PRINT_TEMPLATE_ACCENT_COLOR,
});

watch(
  () => form.PRINT_COMPANY_LOGO,
  () => {
    logoError.value = false;
  }
);

const { loadStatus, loadError, canSave, reload, markClean } = useSettingsForm({
  fallbackError: t('common.loadFailed', 'Failed to load settings'),
  load: async () => {
    const res = await authFetch('/api/manage/settings');
    const json = await res.json();
    if (!json?.success) {
      throw new Error(json?.error || t('common.loadFailed', 'Failed to load settings'));
    }
    const pt = json.data?.printTemplate || {};
    const hydrated = {
      PRINT_COMPANY_NAME: pt.PRINT_COMPANY_NAME || DEFAULT_SETTINGS.PRINT_COMPANY_NAME,
      PRINT_COMPANY_LOGO: sanitizePrintLogoUrl(pt.PRINT_COMPANY_LOGO),
      PRINT_COMPANY_ADDRESS: pt.PRINT_COMPANY_ADDRESS || DEFAULT_SETTINGS.PRINT_COMPANY_ADDRESS,
      PRINT_COMPANY_PHONE: pt.PRINT_COMPANY_PHONE || DEFAULT_SETTINGS.PRINT_COMPANY_PHONE,
      PRINT_FOOTER_TEXT: pt.PRINT_FOOTER_TEXT || DEFAULT_SETTINGS.PRINT_FOOTER_TEXT,
      PRINT_SHOW_QR_CODE: pt.PRINT_SHOW_QR_CODE || DEFAULT_SETTINGS.PRINT_SHOW_QR_CODE,
      PRINT_TEMPLATE_ACCENT_COLOR: sanitizePrintAccentColor(pt.PRINT_TEMPLATE_ACCENT_COLOR),
    };
    Object.assign(printTemplateSettings.value, hydrated);
    Object.assign(form, hydrated);
  },
  getSnapshot: () => JSON.stringify(form),
});

const saveSettings = async () => {
  if (!canSave.value) return;
  const result = await batchSave([
    { key: 'PRINT_COMPANY_NAME', value: form.PRINT_COMPANY_NAME, category: 'printTemplate' },
    { key: 'PRINT_COMPANY_LOGO', value: form.PRINT_COMPANY_LOGO, category: 'printTemplate' },
    { key: 'PRINT_COMPANY_ADDRESS', value: form.PRINT_COMPANY_ADDRESS, category: 'printTemplate' },
    { key: 'PRINT_COMPANY_PHONE', value: form.PRINT_COMPANY_PHONE, category: 'printTemplate' },
    { key: 'PRINT_FOOTER_TEXT', value: form.PRINT_FOOTER_TEXT, category: 'printTemplate' },
    { key: 'PRINT_SHOW_QR_CODE', value: form.PRINT_SHOW_QR_CODE, category: 'printTemplate' },
    {
      key: 'PRINT_TEMPLATE_ACCENT_COLOR',
      value: form.PRINT_TEMPLATE_ACCENT_COLOR,
      category: 'printTemplate',
    },
  ]);
  if (result.ok) {
    markClean();
  }
};

onMounted(() => {
  void reload();
});
</script>

<style scoped>
.print-paper-preview {
  color-scheme: light;
  background-color: var(--color-white, #ffffff);
  color: var(--color-gray-900);
  border-color: var(--color-gray-200);
  --text-main: var(--color-gray-900);
  --text-secondary: var(--color-gray-600);
  --text-muted: var(--color-gray-500);
  --border-color: var(--color-gray-200);
}
</style>
