/**
 * 打印模板配置 Composable
 * @module composables/usePrintTemplate
 */
import { ref, type Ref } from 'vue';
import { useAuth } from '@/composables/useAuth';
import { registerSessionCleanup } from '@/utils/session-cleanup';

/** 打印模板原始设置（字符串值，与数据库存储一致） */
export interface PrintTemplateRawSettings {
  PRINT_COMPANY_NAME: string;
  PRINT_COMPANY_LOGO: string;
  PRINT_COMPANY_ADDRESS: string;
  PRINT_COMPANY_PHONE: string;
  PRINT_FOOTER_TEXT: string;
  PRINT_SHOW_QR_CODE: string;
  PRINT_TEMPLATE_ACCENT_COLOR: string;
}

/** 打印模板解析后的设置 */
export interface PrintTemplateParsedSettings {
  companyName: string;
  companyLogo: string;
  companyAddress: string;
  companyPhone: string;
  footerText: string;
  showQrCode: boolean;
  accentColor: string;
}

const DEFAULT_SETTINGS: PrintTemplateRawSettings = {
  PRINT_COMPANY_NAME: 'kk-life',
  PRINT_COMPANY_LOGO: '',
  PRINT_COMPANY_ADDRESS: '',
  PRINT_COMPANY_PHONE: '',
  PRINT_FOOTER_TEXT: '',
  PRINT_SHOW_QR_CODE: 'false',
  PRINT_TEMPLATE_ACCENT_COLOR: '#111827',
};

const SAFE_COLOR_PATTERN =
  /^(#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.\s,/%]+\)|hsla?\(\s*[\d.\s,/%]+\))$/;

/**
 * 校验打印 Logo URL 仅允许安全协议（站内相对路径、http(s)、data:image/*），
 * 拦截 javascript: / data:text/html 等危险协议
 */
export function sanitizePrintLogoUrl(rawUrl: unknown): string {
  const value = String(rawUrl || '').trim();
  if (!value) return '';
  if (value.startsWith('/') && !value.startsWith('//')) {
    return value;
  }
  if (/^data:image\/(png|jpe?g|gif|webp|avif);base64,/i.test(value)) {
    return value;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
  } catch {
    // 非法 URL 一律丢弃
  }
  return '';
}

/**
 * 校验强调色白名单格式，防止非法 CSS 注入
 */
export function sanitizePrintAccentColor(
  rawColor: unknown,
  fallback: string = DEFAULT_SETTINGS.PRINT_TEMPLATE_ACCENT_COLOR
): string {
  const value = String(rawColor || '').trim();
  return SAFE_COLOR_PATTERN.test(value) ? value : fallback;
}

const printTemplateSettings: Ref<PrintTemplateRawSettings> = ref({ ...DEFAULT_SETTINGS });
const isLoaded: Ref<boolean> = ref(false);
const isLoading: Ref<boolean> = ref(false);
let inflightLoadPromise: Promise<PrintTemplateRawSettings> | null = null;
let sessionEpoch = 0;

/**
 * 重置打印模板缓存（供登出 / 401 会话清理调用）
 */
export function resetPrintTemplateState(): void {
  sessionEpoch += 1;
  printTemplateSettings.value = { ...DEFAULT_SETTINGS };
  isLoaded.value = false;
  isLoading.value = false;
  inflightLoadPromise = null;
}

registerSessionCleanup(resetPrintTemplateState);

export function usePrintTemplate() {
  const { authFetch } = useAuth();

  const loadSettings = async (force = false): Promise<PrintTemplateRawSettings> => {
    if (isLoaded.value && !force) return printTemplateSettings.value;

    // 并发调用共享同一在途 Promise，避免第二个调用立刻拿到未水合的默认配置
    if (inflightLoadPromise && !force) {
      return inflightLoadPromise;
    }

    const activeEpoch = sessionEpoch;
    const run = async (): Promise<PrintTemplateRawSettings> => {
      try {
        isLoading.value = true;
        const res = await authFetch('/api/manage/settings');
        const json = await res.json();
        if (activeEpoch !== sessionEpoch) return printTemplateSettings.value;

        if (json.success && json.data && json.data.printTemplate) {
          const pt = json.data.printTemplate;
          printTemplateSettings.value = {
            PRINT_COMPANY_NAME: pt.PRINT_COMPANY_NAME || DEFAULT_SETTINGS.PRINT_COMPANY_NAME,
            PRINT_COMPANY_LOGO: sanitizePrintLogoUrl(pt.PRINT_COMPANY_LOGO),
            PRINT_COMPANY_ADDRESS:
              pt.PRINT_COMPANY_ADDRESS || DEFAULT_SETTINGS.PRINT_COMPANY_ADDRESS,
            PRINT_COMPANY_PHONE: pt.PRINT_COMPANY_PHONE || DEFAULT_SETTINGS.PRINT_COMPANY_PHONE,
            PRINT_FOOTER_TEXT: pt.PRINT_FOOTER_TEXT || DEFAULT_SETTINGS.PRINT_FOOTER_TEXT,
            PRINT_SHOW_QR_CODE: pt.PRINT_SHOW_QR_CODE || DEFAULT_SETTINGS.PRINT_SHOW_QR_CODE,
            PRINT_TEMPLATE_ACCENT_COLOR: sanitizePrintAccentColor(pt.PRINT_TEMPLATE_ACCENT_COLOR),
          };
        }
        isLoaded.value = true;
      } catch (e) {
        console.warn('[PrintTemplate] 加载模板设置失败:', e);
      } finally {
        if (activeEpoch === sessionEpoch) {
          isLoading.value = false;
          inflightLoadPromise = null;
        }
      }

      return printTemplateSettings.value;
    };

    inflightLoadPromise = run();
    return inflightLoadPromise;
  };

  const getSettingsParsed = (): PrintTemplateParsedSettings => {
    return {
      companyName: printTemplateSettings.value.PRINT_COMPANY_NAME,
      companyLogo: sanitizePrintLogoUrl(printTemplateSettings.value.PRINT_COMPANY_LOGO),
      companyAddress: printTemplateSettings.value.PRINT_COMPANY_ADDRESS,
      companyPhone: printTemplateSettings.value.PRINT_COMPANY_PHONE,
      footerText: printTemplateSettings.value.PRINT_FOOTER_TEXT,
      showQrCode: printTemplateSettings.value.PRINT_SHOW_QR_CODE === 'true',
      accentColor: sanitizePrintAccentColor(
        printTemplateSettings.value.PRINT_TEMPLATE_ACCENT_COLOR
      ),
    };
  };

  return {
    printTemplateSettings,
    isLoaded,
    isLoading,
    loadSettings,
    getSettingsParsed,
    DEFAULT_SETTINGS,
  };
}
