import { ref, computed, type Ref, type ComputedRef } from 'vue';
// 仅同步打入默认基准语言的核心首屏包（zh-CN/core）；
// 销售与交易领域（sales）及管理后台运维领域（admin）在进入对应门户路由前由 router.beforeEach 并行预载，
// 非默认语言（en-US）同样按门户分包按需加载，彻底瘦身首屏 main.js 且确保 0 键名闪烁（0 FOUC）。
import zhCNCore from '@/locales/zh-CN/core';

export type LocaleCode = 'zh-CN' | 'en-US';
export type LocaleScope = 'core' | 'sales' | 'admin';
type LocaleMessages = Record<string, unknown>;
type LocaleLoader = () => Promise<LocaleMessages>;

const LOCALE_STORAGE_KEY = 'app-locale';
const DEFAULT_LOCALE: LocaleCode = 'zh-CN';

const SUPPORTED_LOCALES: readonly LocaleCode[] = ['zh-CN', 'en-US'];

const HTML_LANG: Record<LocaleCode, string> = {
  'zh-CN': 'zh',
  'en-US': 'en',
};

const SCOPE_LOADERS: Record<LocaleCode, Partial<Record<LocaleScope, LocaleLoader>>> = {
  'zh-CN': {
    sales: async () => {
      const mod = await import('@/locales/zh-CN/sales-bundle');
      return (mod.default || mod) as LocaleMessages;
    },
    admin: async () => {
      const mod = await import('@/locales/zh-CN/admin-bundle');
      return (mod.default || mod) as LocaleMessages;
    },
  },
  'en-US': {
    core: async () => {
      const mod = await import('@/locales/en/core');
      return (mod.default || mod) as LocaleMessages;
    },
    sales: async () => {
      const mod = await import('@/locales/en/sales-bundle');
      return (mod.default || mod) as LocaleMessages;
    },
    admin: async () => {
      const mod = await import('@/locales/en/admin-bundle');
      return (mod.default || mod) as LocaleMessages;
    },
  },
};

const loadedMessages: Record<LocaleCode, LocaleMessages> = {
  'zh-CN': { ...(zhCNCore as LocaleMessages) },
  'en-US': {},
};

const loadedScopes: Record<LocaleCode, Set<LocaleScope>> = {
  'zh-CN': new Set<LocaleScope>(['core']),
  'en-US': new Set<LocaleScope>(),
};

// 记录当前会话已进入的门户作用域：切换语言时一并加载全部活跃作用域，确保零回退闪烁
const activeScopes = new Set<LocaleScope>(['core']);
const inflightScopeLoads = new Map<string, Promise<boolean>>();
const localeRevision: Ref<number> = ref(0);
const loadingLocale: Ref<LocaleCode | null> = ref(null);
let switchSeq = 0;

const isSupportedLocale = (lang: string): lang is LocaleCode =>
  (SUPPORTED_LOCALES as readonly string[]).includes(lang);

/**
 * 按路由路径解析需要就绪的词典门户作用域：
 * - /admin* 需要 core + sales + admin
 * - /sales* 需要 core + sales
 * - 登录页、公开画廊/空间等仅需 core（已在 main.js 同步就绪）
 */
export function resolveLocaleScopesForPath(path: string = ''): LocaleScope[] {
  const normalized = String(path || '').trim();
  if (normalized === '/admin' || normalized.startsWith('/admin/')) {
    return ['core', 'sales', 'admin'];
  }
  if (normalized === '/sales' || normalized.startsWith('/sales/')) {
    return ['core', 'sales'];
  }
  return ['core'];
}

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

function mergeScopeMessages(lang: LocaleCode, scope: LocaleScope, dict: LocaleMessages): void {
  Object.assign(loadedMessages[lang], dict);
  loadedScopes[lang].add(scope);
  localeRevision.value += 1;
}

/**
 * 按需加载指定语言的单个门户分包（Single-Flight 去重，加载失败自动清理并发锁允许重试）
 */
export async function ensureLocaleScopeLoaded(
  scope: LocaleScope,
  lang: string = currentLocale.value
): Promise<boolean> {
  if (!isSupportedLocale(lang)) return false;
  activeScopes.add(scope);

  if (loadedScopes[lang].has(scope)) {
    return true;
  }

  const key = `${lang}:${scope}`;
  const existing = inflightScopeLoads.get(key);
  if (existing) return existing;

  const loader = SCOPE_LOADERS[lang]?.[scope];
  if (!loader) {
    return loadedScopes[lang].has(scope);
  }

  const promise = loader()
    .then((dict) => {
      mergeScopeMessages(lang, scope, dict);
      return true;
    })
    .catch((err) => {
      console.warn(`[i18n] Failed to lazy-load locale scope "${key}":`, err);
      return false;
    })
    .finally(() => {
      inflightScopeLoads.delete(key);
    });

  inflightScopeLoads.set(key, promise);
  return promise;
}

/**
 * 按需加载指定语言的全部当前活跃门户分包（Single-Flight 去重，加载失败可重试）
 */
export async function ensureLocaleLoaded(lang: string): Promise<boolean> {
  if (!isSupportedLocale(lang)) return false;
  const requiredScopes = [...activeScopes];
  const allLoaded = requiredScopes.every((scope) => loadedScopes[lang].has(scope));
  if (allLoaded) return true;

  loadingLocale.value = lang;
  try {
    const results = await Promise.all(
      requiredScopes.map((scope) => ensureLocaleScopeLoaded(scope, lang))
    );
    return results.every(Boolean);
  } finally {
    if (loadingLocale.value === lang) {
      loadingLocale.value = null;
    }
  }
}

/**
 * 路由前置门户词典预载：进入 /sales 或 /admin 前并行确保基准语言（zh-CN）与当前活跃语言的
 * 目标门户词典均已就绪，实现首屏瘦身与 0 键名闪烁（0 FOUC）。
 */
export async function ensureRouteLocaleReady(path: string): Promise<boolean> {
  const scopes = resolveLocaleScopesForPath(path);
  for (const scope of scopes) {
    activeScopes.add(scope);
  }

  const activeLang = currentLocale.value;
  const tasks: Array<Promise<boolean>> = [];

  for (const scope of scopes) {
    if (!loadedScopes[DEFAULT_LOCALE].has(scope)) {
      tasks.push(ensureLocaleScopeLoaded(scope, DEFAULT_LOCALE));
    }
    if (activeLang !== DEFAULT_LOCALE && !loadedScopes[activeLang].has(scope)) {
      tasks.push(ensureLocaleScopeLoaded(scope, activeLang));
    }
  }

  if (tasks.length === 0) {
    return true;
  }

  const results = await Promise.all(tasks);
  return results.every(Boolean);
}

/**
 * 测试辅助：在单元测试环境同步注册门户词典（避免未走路由导航的组件单测缺失作用域文案）
 */
export function registerLocaleScopeMessages(
  lang: LocaleCode,
  scope: LocaleScope,
  messages: LocaleMessages
): void {
  if (!isSupportedLocale(lang)) return;
  activeScopes.add(scope);
  mergeScopeMessages(lang, scope, messages);
}

/**
 * 测试辅助：将语言分包状态重置为冷启动 core-only 状态（供门户拆包与懒加载行为测试使用）
 */
export function resetLocaleScopesForTests(): void {
  inflightScopeLoads.clear();
  activeScopes.clear();
  activeScopes.add('core');

  loadedMessages['zh-CN'] = { ...(zhCNCore as LocaleMessages) };
  loadedMessages['en-US'] = {};

  loadedScopes['zh-CN'] = new Set<LocaleScope>(['core']);
  loadedScopes['en-US'] = new Set<LocaleScope>();

  currentLocale.value = DEFAULT_LOCALE;
  loadingLocale.value = null;
  localeRevision.value += 1;
}

/**
 * 测试诊断辅助：读取当前已加载的门户作用域集合
 */
export function getLoadedLocaleScopesForTests(lang: LocaleCode = DEFAULT_LOCALE): LocaleScope[] {
  return [...(loadedScopes[lang] || [])];
}

// 若用户持久化偏好为非默认语言，启动后立即后台水合对应语言分包（期间 t() 平滑回退 zh-CN）
if (!loadedScopes[currentLocale.value].has('core')) {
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
   * 切换当前语言：已加载全部活跃作用域时同步提交，未加载时异步按需拉取并带序列号防竞态覆盖
   */
  const setLocale = (lang: string): Promise<boolean> => {
    if (!isSupportedLocale(lang)) return Promise.resolve(false);

    const mySeq = ++switchSeq;
    const allActiveLoaded = [...activeScopes].every((scope) => loadedScopes[lang].has(scope));
    if (allActiveLoaded) {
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
    loadLocaleScope: ensureLocaleScopeLoaded,
    ensureRouteLocaleReady,
    setLocale,
  };
}
