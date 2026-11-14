export const CURRENCY_OPTIONS = [
  { code: 'CNY', symbol: '¥', label: '人民币' },
  { code: 'USD', symbol: '$', label: 'US Dollar' },
  { code: 'EUR', symbol: '€', label: 'Euro' },
  { code: 'GBP', symbol: '£', label: 'British Pound' },
  { code: 'JPY', symbol: '¥', label: '日本円' },
] as const;

import { useI18n } from '@/composables/useI18n';

/** label 字段的兜底映射（locale 缺 key 时使用） */
const CURRENCY_LABEL_FALLBACKS: Record<string, string> = Object.fromEntries(
  CURRENCY_OPTIONS.map((currency) => [currency.code, currency.label])
);

/**
 * 币种显示名（i18n 优先，common.currency.<code>）
 * 此前 label 是混写硬编码（人民币 / US Dollar / 日本円 三种语言并存），
 * 英文界面会出现 "CNY · 人民币"
 */
export const getCurrencyLabel = (code: string): string => {
  const { t } = useI18n();
  const translated = t(`common.currency.${code}`);
  return translated !== `common.currency.${code}` ? translated : CURRENCY_LABEL_FALLBACKS[code] || code;
};

export const CURRENCY_SYMBOLS: Record<string, string> = Object.fromEntries(
  CURRENCY_OPTIONS.map((currency) => [currency.code, currency.symbol])
);

export const CURRENCY_CODE_SET: Set<string> = new Set(CURRENCY_OPTIONS.map((currency) => currency.code));
