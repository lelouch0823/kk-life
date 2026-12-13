import { afterEach, describe, expect, it } from 'vitest';
import { useI18n, ensureLocaleLoaded } from '../useI18n';

describe('useI18n fallback and lazy locale behavior', () => {
  afterEach(async () => {
    const { setLocale } = useI18n();
    await setLocale('zh-CN');
  });

  it('returns fallback string when translation key is missing', () => {
    const { t } = useI18n();
    expect(t('not.exist', 'Fallback')).toBe('Fallback');
  });

  it('returns translation value instead of fallback for existing key', () => {
    const { t } = useI18n();
    expect(t('ai.assistant', 'Fallback')).not.toBe('Fallback');
  });

  it('lazy-loads en-US on demand and updates locale + document lang', async () => {
    const { t, locale, setLocale, supportedLocales } = useI18n();
    expect(supportedLocales).toEqual(['zh-CN', 'en-US']);

    const switched = await setLocale('en-US');
    expect(switched).toBe(true);
    expect(locale.value).toBe('en-US');
    expect(document.documentElement.lang).toBe('en');
    expect(t('common.cancel')).toBe('Cancel');
  });

  it('rejects unsupported locales without mutating active locale', async () => {
    const { locale, setLocale } = useI18n();
    await setLocale('zh-CN');

    const ok = await setLocale('fr-FR');
    expect(ok).toBe(false);
    expect(locale.value).toBe('zh-CN');
    await expect(ensureLocaleLoaded('ja-JP')).resolves.toBe(false);
  });

  it('deduplicates rapid locale switches so the latest selection wins', async () => {
    const { locale, setLocale } = useI18n();
    const first = setLocale('en-US');
    const second = setLocale('zh-CN');
    const [, secondResult] = await Promise.all([first, second]);

    expect(secondResult).toBe(true);
    expect(locale.value).toBe('zh-CN');
    expect(document.documentElement.lang).toBe('zh');
  });
});
