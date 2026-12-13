import { ref, computed, type Ref, type ComputedRef } from 'vue';
// 仅同步打入默认基准语言（zh-CN），非默认语言（en-US）通过动态 import() 按需分包加载，
// 避免首屏入口 main.js 强制承载全量双语词典。
import zhCN from '@/locales/zh-CN/index';

export type LocaleCode = 'zh-CN' | 'en-US';
type LocaleMessages = Record<string, unknown>;
type LocaleLoader = () => Promise<LocaleMessages>;

const LOCALE_STORAGE_KEY = 'app-locale';
const DEFAULT_LOCALE: LocaleCode = 'zh-CN';

const SUPPORTED_LOCALES: readonly LocaleCode[] = ['zh-CN', 'en-US'];

const HTML_LANG: Record<LocaleCode, string> = {
  'zh-CN': 'zh',
  'en-US': 'en',
};

const LOCALE_LOADERS: Partial<Record<LocaleCode, LocaleLoader>> = {
  'en-US': async () => {
    const mod = await import('@/locales/en/index');
    return (mod.default || mod) as LocaleMessages;
  },
};

const loadedMessages: Partial<Record<LocaleCode, LocaleMessages>> = {
  'zh-CN': zhCN as LocaleMessages,
};

const inflightLoads = new Map<LocaleCode, Promise<boolean>>();
const localeRevision: Ref<number> = ref(0);
const loadingLocale: Ref<LocaleCode | null> = ref(null);
let switchSeq = 0;

const isSupportedLocale = (lang: string): lang is LocaleCode =>
  (SUPPORTED_LOCALES as readonly string[]).includes(lang);

/** 读取持久化的语言选择（SSR/测试环境无 localStorage 时回退默认值） */
const readPersistedLocale = (): LocaleCode => {
  try {
    const saved = globalThis.localStorage?.getItem(LOCALE_STORAGE_KEY);
    if (saved && isSupportedLocale(saved)) return saved;
  } catch {
    /* localStorage 不可用时忽略 */
  }
  return DEFAULT_LOCALE;
};

const currentLocale: Ref<LocaleCode> = ref(readPersistedLocale());

const applyDocumentLang = (locale: LocaleCode): void => {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = HTML_LANG[locale] || 'zh';
};

// 启动时同步 <html lang>（index.html 默认 zh）
applyDocumentLang(currentLocale.value);

/**
 * 按需加载指定语言词典（Single-Flight 去重，加载失败自动清理并发锁允许重试）
 */
export async function ensureLocaleLoaded(lang: string): Promise<boolean> {
  if (!isSupportedLocale(lang)) return false;
  if (loadedMessages[lang]) return true;

  const existing = inflightLoads.get(lang);
  if (existing) return existing;

  const loader = LOCALE_LOADERS[lang];
  if (!loader) return false;

  loadingLocale.value = lang;
  const promise = loader()
    .then((dict) => {
      loadedMessages[lang] = dict;
      localeRevision.value += 1;
      return true;
    })
    .catch((err) => {
      console.warn(`[i18n] Failed to lazy-load locale "${lang}":`, err);
      return false;
    })
    .finally(() => {
      inflightLoads.delete(lang);
      if (loadingLocale.value === lang) {
        loadingLocale.value = null;
      }
    });

  inflightLoads.set(lang, promise);
  return promise;
}

// 若用户持久化偏好为非默认语言，启动后立即后台水合对应语言分包（期间 t() 平滑回退 zh-CN）
if (!loadedMessages[currentLocale.value]) {
  void ensureLocaleLoaded(currentLocale.value);
}

/**
 * 按路径解析 locale 树中的字符串；任何一级缺失都返回 undefined
 */
const resolve = (
  locale: LocaleMessages | undefined,
  path: string
): string | undefined => {
  if (!locale) return undefined;
  const keys = path.split('.');
  let value: unknown = locale;
  for (const key of keys) {
    if (value && typeof value === 'object' && key in (value as Record<string, unknown>)) {
      value = (value as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }
  return typeof value === 'string' ? value : undefined;
};

export function useI18n() {
  /**
   * 翻译函数，支持四种调用形式：
   * - t(path)                         无参
   * - t(path, { count: 1 })           带插值参数
   * - t(path, '兜底文案')              带兜底文案
   * - t(path, '兜底 {n}', { n: 1 })    兜底 + 插值参数（三参形式）
   */
  const t = (
    path: string,
    paramsOrFallback: Record<string, unknown> | string = {},
    extraParams: Record<string, unknown> = {}
  ): string => {
    const hasFallback = typeof paramsOrFallback === 'string';
    const fallback: string | undefined = hasFallback ? paramsOrFallback : undefined;
    const params: Record<string, unknown> = hasFallback
      ? extraParams
      : paramsOrFallback && typeof paramsOrFallback === 'object'
        ? paramsOrFallback
        : {};

    // 建立响应式依赖：异步词典加载完成后自动触发模板与 computed 重算
    const activeLocale = currentLocale.value;
    void localeRevision.value;

    // 当前语言 → zh-CN（基准语言兜底）→ 调用方兜底文案 → 原始路径。
    // 回退链保证英文包加载中或缺键时用户看到中文而不是 "settings.xxx.yyy"
    const value =
      resolve(loadedMessages[activeLocale], path) ?? resolve(loadedMessages[DEFAULT_LOCALE], path);
    const template = value ?? fallback;

    if (template === undefined) {
      return path;
    }

    // Simple interpolation: {count} -> 10（三参 fallback 同样支持插值）
    if (Object.keys(params).length > 0) {
      return template.replace(/{(\w+)}/g, (_, key: string) => {
        const paramValue = params[key];
        return paramValue !== undefined ? String(paramValue) : `{${key}}`;
      });
    }

    return template;
  };

  const commitLocale = (lang: LocaleCode): void => {
    currentLocale.value = lang;
    try {
      globalThis.localStorage?.setItem(LOCALE_STORAGE_KEY, lang);
    } catch {
      /* 持久化失败不影响本次切换 */
    }
    applyDocumentLang(lang);
  };

  /**
   * 切换当前语言：已加载词典同步提交，未加载词典异步按需拉取并带序列号防竞态覆盖
   */
  const setLocale = (lang: string): Promise<boolean> => {
    if (!isSupportedLocale(lang)) return Promise.resolve(false);

    const mySeq = ++switchSeq;
    if (loadedMessages[lang]) {
      commitLocale(lang);
      return Promise.resolve(true);
    }

    return ensureLocaleLoaded(lang).then((ok) => {
      if (!ok || mySeq !== switchSeq) {
        return false;
      }
      commitLocale(lang);
      return true;
    });
  };

  return {
    t,
    locale: computed((): string => currentLocale.value) as ComputedRef<string>,
    isLoadingLocale: computed((): boolean => loadingLocale.value !== null) as ComputedRef<boolean>,
    supportedLocales: [...SUPPORTED_LOCALES] as string[],
    loadLocale: ensureLocaleLoaded,
    setLocale,
  };
}
