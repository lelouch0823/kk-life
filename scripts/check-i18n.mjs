#!/usr/bin/env node
/**
 * ╔══════════════════════════════════════════════════════════════╗
 * ║           kk-life i18n 多语言完整性审计脚本 (SOTA)           ║
 * ╠══════════════════════════════════════════════════════════════╣
 * ║  功能:                                                       ║
 * ║  1. 静态键扫描 — t/$t/translate 单双引号与无插值反引号字面量 ║
 * ║  2. 动态键推断 — t/`$t`/包装辅助函数模板展开并强制覆盖断言   ║
 * ║  3. 跨语言对比 — zh-CN 与 en 缺失/多余键双向 fail-closed     ║
 * ║  4. 插值参数校验 — {param} 占位符跨语言一致（fail-closed）   ║
 * ║  5. 反模式拦截 — 禁止 t('k') || 'fallback' 硬编码回退        ║
 * ║  6. 高置信死键棘轮 — 零回流门禁（默认 maxHighConfidenceDead=0）║
 * ╚══════════════════════════════════════════════════════════════╝
 *
 * 用法:
 *   node scripts/check-i18n.mjs                 # 默认 fail-closed 检查
 *   node scripts/check-i18n.mjs --json          # JSON 格式输出
 *   node scripts/check-i18n.mjs --fix-report    # 生成修复建议文件
 *   node scripts/check-i18n.mjs --strict        # 严格模式（任意孤儿键均失败）
 *   node scripts/check-i18n.mjs --no-color      # 禁用颜色
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_REQUIRE = createRequire(import.meta.url);

// 动态键包装函数（内部均转发至 useI18n().t），避免将其动态模板误判为死键
const DYNAMIC_WRAPPER_NAMES = [
  'lookupAuditLabel',
  'lookupEventLabel',
  'translateWithFallback',
];

async function loadEsbuildBuild() {
  const importModule = new Function('specifier', 'return import(specifier);');
  const mod = await importModule('esbuild');
  return mod.build;
}

export function parseCliArgs(argv = [], options = {}) {
  const args = new Set(argv);
  const isTTY = options.isTTY ?? process.stdout.isTTY;

  return {
    jsonMode: args.has('--json'),
    fixReport: args.has('--fix-report'),
    strict: args.has('--strict'),
    noColor: args.has('--no-color') || !isTTY,
  };
}

export function createColorTools(noColor = false) {
  return noColor
    ? {
        red: (text) => text,
        green: (text) => text,
        yellow: (text) => text,
        cyan: (text) => text,
        dim: (text) => text,
        bold: (text) => text,
        magenta: (text) => text,
        reset: '',
      }
    : {
        red: (text) => `\x1b[31m${text}\x1b[0m`,
        green: (text) => `\x1b[32m${text}\x1b[0m`,
        yellow: (text) => `\x1b[33m${text}\x1b[0m`,
        cyan: (text) => `\x1b[36m${text}\x1b[0m`,
        dim: (text) => `\x1b[2m${text}\x1b[0m`,
        bold: (text) => `\x1b[1m${text}\x1b[0m`,
        magenta: (text) => `\x1b[35m${text}\x1b[0m`,
        reset: '\x1b[0m',
      };
}

export function createConfig(root = DEFAULT_ROOT) {
  return {
    scanDirs: [path.join(root, 'src')],
    extensions: ['.vue', '.js', '.ts', '.jsx', '.tsx'],
    ignoreDirs: new Set(['node_modules', '.git', 'dist', '__tests__', '__mocks__']),
    locales: {
      'zh-CN': path.join(root, 'src/locales/zh-CN/index.js'),
      en: path.join(root, 'src/locales/en/index.js'),
    },
    primaryLocale: 'zh-CN',
    // 后端直接向数据库写入并由前端 renderNotificationText 翻译的通知键真源
    extraReferenceFiles: [
      path.join(root, 'functions/services/consumers/notification-consumer.js'),
    ],
    // 历史持久化 D1 数据兼容键（OrderTimeline.vue / notification-text.ts 运行时兜底翻译）
    preservedKeyPatterns: [
      /^order\.timeline\.(?:history\.reason|reasons)\./,
      /^notification\.order\.(?:created|updated|commented|statusChanged|batchStatusChanged)Desc$/,
      /^notification\.order\.batchStatusChanged$/,
    ],
    // 高置信死键零回流上限棘轮（设为 null 可关闭）
    maxHighConfidenceDead: 0,
    ignoreKeys: new Set(['.', '..', '.select-dropdown', 'html2pdf.js']),
    ignorePatterns: [/^\d/, /^https?:\/\//, /^[A-Z_]+$/, /\.(vue|js|ts|css|json)$/, /^\/\w/],
  };
}

export async function bundleAndLoad(filePath, options = {}) {
  const buildImpl = options.buildImpl || (await loadEsbuildBuild());
  const requireFn = options.requireFn || DEFAULT_REQUIRE;
  const result = await buildImpl({
    entryPoints: [filePath],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    logLevel: 'silent',
  });

  const moduleRecord = { exports: {} };
  const wrapper = new Function('module', 'exports', 'require', result.outputFiles[0].text);
  wrapper(moduleRecord, moduleRecord.exports, requireFn);
  return moduleRecord.exports.default || moduleRecord.exports;
}

export function walkDir(dir, callback, options = {}) {
  const fsModule = options.fsModule || fs;
  const pathModule = options.pathModule || path;
  const ignoreDirs = options.ignoreDirs || new Set();
  const extensions = options.extensions || [];

  if (!fsModule.existsSync(dir)) {
    return;
  }

  for (const entry of fsModule.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = pathModule.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!ignoreDirs.has(entry.name)) {
        walkDir(fullPath, callback, options);
      }
      continue;
    }

    if (extensions.some((ext) => entry.name.endsWith(ext))) {
      callback(fullPath);
    }
  }
}

export function flattenKeys(obj, prefix = '') {
  const keys = [];

  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;

    if (value && typeof value === 'object' && !Array.isArray(value)) {
      keys.push(...flattenKeys(value, fullKey));
    } else if (Array.isArray(value)) {
      keys.push(fullKey);
      value.forEach((_, index) => keys.push(`${fullKey}.${index}`));
    } else {
      keys.push(fullKey);
    }
  }

  return keys;
}

export function getByPath(obj, keyPath) {
  const parts = keyPath.split('.');
  let current = obj;

  for (const part of parts) {
    if (current && typeof current === 'object' && part in current) {
      current = current[part];
    } else {
      return undefined;
    }
  }

  return current;
}

export function extractParams(value) {
  if (typeof value !== 'string') {
    return new Set();
  }

  const params = new Set();
  const matcher = /\{\s*(\w+)\s*\}/g;
  let match;

  while ((match = matcher.exec(value)) !== null) {
    params.add(match[1]);
  }

  return params;
}

export function shouldIgnoreKey(key, config) {
  if (config.ignoreKeys.has(key)) {
    return true;
  }

  return config.ignorePatterns.some((pattern) => pattern.test(key));
}

export function extractQuotedKeyLiterals(sourceCorpus = '') {
  const literals = new Set();
  if (!sourceCorpus) return literals;
  const quotedRe = /['"`]([a-zA-Z0-9_][\w.+-]*)['"`]/g;
  let match;
  while ((match = quotedRe.exec(sourceCorpus)) !== null) {
    literals.add(match[1]);
  }
  return literals;
}

export function classifyOrphanKeys(orphanKeys = [], sourceCorpusOrSet = '') {
  const literalSet =
    sourceCorpusOrSet instanceof Set
      ? sourceCorpusOrSet
      : extractQuotedKeyLiterals(sourceCorpusOrSet);
  const literalReferenced = [];
  const highConfidenceDead = [];

  for (const key of orphanKeys) {
    if (literalSet.has(key)) {
      literalReferenced.push(key);
    } else {
      highConfidenceDead.push(key);
    }
  }

  return { literalReferenced, highConfidenceDead };
}

/**
 * 剥离单行/块级/HTML 注释并保留换行符，避免注释里的示例代码触发误报，同时保持行号精确一致。
 */
export function stripCommentsPreserveLines(source = '') {
  let out = '';
  let i = 0;
  let quote = null;
  let escaped = false;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    // HTML 注释 <!-- ... -->
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      const stop = end === -1 ? source.length : end + 3;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }

    // 块注释 /* ... */
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }

    // 单行注释 // ...
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i + 2);
      const stop = end === -1 ? source.length : end;
      out += ' '.repeat(stop - i);
      i = stop;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function findMatchingParen(source, openParenIndex) {
  let depth = 0;
  let quote = null;
  let escaped = false;

  for (let i = openParenIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 扫描 AGENTS.md 4.5.6 明文禁止的 `t('k') || 'fallback'` / `$t('k') || 'fallback'` 反模式。
 */
export function scanFallbackAntiPatterns(source = '', relPath = '') {
  const cleaned = stripCommentsPreserveLines(source);
  const violations = [];
  const callRe = /(?<![\w.$])(?:\$)?t\s*\(/g;
  let match;

  while ((match = callRe.exec(cleaned)) !== null) {
    // 排除位于比较运算右侧的布尔逻辑（如 `a === t('common.close') || b`）
    const beforeTrimmed = cleaned.slice(Math.max(0, match.index - 16), match.index).trimEnd();
    if (/(?:===|!==|==|!=|<=|>=|<|>)$/.test(beforeTrimmed)) {
      continue;
    }

    const openParen = match.index + match[0].length - 1;
    const closeParen = findMatchingParen(cleaned, openParen);
    if (closeParen === -1) {
      continue;
    }

    const trailing = cleaned.slice(closeParen + 1);
    const fallbackMatch = trailing.match(/^\s*(\|\|(?!\s*=)|\?\?)\s*(['"`])/);
    if (!fallbackMatch) {
      continue;
    }

    const line = (cleaned.slice(0, match.index).match(/\n/g) || []).length + 1;
    const snippetEnd = Math.min(cleaned.length, closeParen + 1 + fallbackMatch[0].length + 28);
    const snippet = source
      .slice(match.index, snippetEnd)
      .split(/\r?\n/)[0]
      .trim();
    violations.push({
      file: relPath,
      line,
      operator: fallbackMatch[1],
      snippet,
    });
  }

  return violations;
}

function buildPatternBounds(pattern) {
  if (typeof pattern.template === 'string' && /\$\{[^}]+\}/.test(pattern.template)) {
    const parts = pattern.template.split(/\$\{[^}]+\}/);
    return {
      rawPrefix: parts[0] || '',
      rawSuffix: parts[1] || '',
    };
  }
  return {
    rawPrefix: pattern.prefix ? `${pattern.prefix}.` : '',
    rawSuffix: pattern.suffix ? `.${pattern.suffix}` : '',
  };
}

function patternMatchesKey(pattern, key) {
  const { rawPrefix, rawSuffix } = buildPatternBounds(pattern);
  if (!rawPrefix || !key.startsWith(rawPrefix)) {
    return false;
  }
  if (rawSuffix && !key.endsWith(rawSuffix)) {
    return false;
  }
  return true;
}

export function scanSourceKeys(options = {}) {
  const config = options.config || createConfig(options.root || DEFAULT_ROOT);
  const fsModule = options.fsModule || fs;
  const pathModule = options.pathModule || path;
  const root = options.root || DEFAULT_ROOT;
  const staticKeys = new Map();
  const dynamicPatterns = [];
  const fallbackAntiPatterns = [];
  const nonLocaleChunks = [];

  // 静态键：支持 t / $t / translate / translateWithFallback，支持单双引号与无插值反引号字面量
  const staticRe =
    /(?<![\w.$])(?:\$t|t|translate)\s*\(\s*(?:'([a-zA-Z0-9_][\w.+-]*)'|"([a-zA-Z0-9_][\w.+-]*)"|`([a-zA-Z0-9_][\w.+-]*)`)/g;
  const wrapperStaticRe =
    /\btranslateWithFallback\s*\(\s*t\s*,\s*(?:'([a-zA-Z0-9_][\w.+-]*)'|"([a-zA-Z0-9_][\w.+-]*)"|`([a-zA-Z0-9_][\w.+-]*)`)/g;

  // 动态模板：支持 t / $t / translate 及已登记动态包装函数
  const wrapperGroup = DYNAMIC_WRAPPER_NAMES.join('|');
  const dynamicRe = new RegExp(
    `(?<![\\w.$])(?:\\$t|t|translate|${wrapperGroup})\\s*\\(\\s*(?:t\\s*,\\s*)?\`([^\`]*\\$\\{[^}]+\\}[^\`]*)\``,
    'g'
  );
  // 本地变量中转：const key = `order.deliveryStatuses.${value}`; ... t(key, ...)
  const localDynamicVarRe =
    /\b(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*`([a-zA-Z][a-zA-Z0-9_]*\.[^`\n]*\$\{[^}]+\}[^`\n]*)`/g;

  const localesDirPrefix = pathModule.join(root, 'src', 'locales') + pathModule.sep;

  const recordStaticKey = (key, relPath) => {
    if (!key || shouldIgnoreKey(key, config)) {
      return;
    }
    if (!staticKeys.has(key)) {
      staticKeys.set(key, new Set());
    }
    staticKeys.get(key).add(relPath);
  };

  const recordDynamicPattern = (template, index, content, relPath, seenInFile) => {
    const parts = template.split(/\$\{[^}]+\}/);
    const prefix = parts[0]?.replace(/\.$/, '') || '';
    const suffix = parts[1]?.replace(/^\./, '') || '';
    const lineNum = (content.substring(0, index).match(/\n/g) || []).length + 1;
    const dedupeKey = `${lineNum}:${template}`;
    if (seenInFile.has(dedupeKey)) {
      return;
    }
    seenInFile.add(dedupeKey);
    dynamicPatterns.push({
      prefix,
      suffix,
      template,
      file: relPath,
      line: lineNum,
    });
  };

  for (const dir of config.scanDirs) {
    walkDir(
      dir,
      (filePath) => {
        const content = fsModule.readFileSync(filePath, 'utf8');
        const cleaned = stripCommentsPreserveLines(content);
        const relPath = pathModule.relative(root, filePath).replace(/\\/g, '/');
        const isLocaleFile = filePath.startsWith(localesDirPrefix);

        if (!isLocaleFile) {
          nonLocaleChunks.push(cleaned);
          fallbackAntiPatterns.push(...scanFallbackAntiPatterns(content, relPath));
        }

        let match;
        staticRe.lastIndex = 0;
        while ((match = staticRe.exec(cleaned)) !== null) {
          recordStaticKey(match[1] || match[2] || match[3], relPath);
        }

        wrapperStaticRe.lastIndex = 0;
        while ((match = wrapperStaticRe.exec(cleaned)) !== null) {
          recordStaticKey(match[1] || match[2] || match[3], relPath);
        }

        const seenDynamicInFile = new Set();
        dynamicRe.lastIndex = 0;
        while ((match = dynamicRe.exec(cleaned)) !== null) {
          recordDynamicPattern(match[1], match.index, cleaned, relPath, seenDynamicInFile);
        }

        localDynamicVarRe.lastIndex = 0;
        while ((match = localDynamicVarRe.exec(cleaned)) !== null) {
          const varName = match[1];
          const template = match[2];
          const usedWithT = new RegExp(`(?<![\\w.$])(?:\\$)?t\\s*\\(\\s*${varName}\\b`).test(cleaned);
          if (usedWithT) {
            recordDynamicPattern(template, match.index, cleaned, relPath, seenDynamicInFile);
          }
        }
      },
      {
        fsModule,
        pathModule,
        ignoreDirs: config.ignoreDirs,
        extensions: config.extensions,
      }
    );
  }

  for (const extraFile of config.extraReferenceFiles || []) {
    if (fsModule.existsSync(extraFile)) {
      const content = fsModule.readFileSync(extraFile, 'utf8');
      nonLocaleChunks.push(stripCommentsPreserveLines(content));
    }
  }

  return {
    staticKeys,
    dynamicPatterns,
    fallbackAntiPatterns,
    sourceCorpus: nonLocaleChunks.join('\n'),
  };
}

export function analyzeDynamicKeys(dynamicPatterns, allLocaleKeys) {
  const coveredPatterns = [];
  const uncoveredPatterns = [];

  for (const pattern of dynamicPatterns) {
    const matchingKeys = allLocaleKeys.filter((key) => patternMatchesKey(pattern, key));

    if (matchingKeys.length > 0) {
      coveredPatterns.push({
        ...pattern,
        matchedCount: matchingKeys.length,
        matchedKeys: matchingKeys.slice(0, 5),
      });
    } else {
      uncoveredPatterns.push(pattern);
    }
  }

  return { coveredPatterns, uncoveredPatterns };
}

export function buildAuditReport({
  locales,
  localeKeys,
  staticKeys,
  dynamicPatterns,
  coveredPatterns,
  uncoveredPatterns,
  fallbackAntiPatterns = [],
  sourceCorpus = '',
  config,
}) {
  const localeNames = Object.keys(locales);
  const primaryKeys = localeKeys[config.primaryLocale];
  const preservedPatterns = config.preservedKeyPatterns || [];
  const report = {
    missingKeys: {},
    asymmetricKeys: {},
    orphanKeys: {},
    orphanBreakdown: {},
    paramMismatches: [],
    emptyValues: {},
    fallbackAntiPatterns,
    dynamicAnalysis: {
      covered: coveredPatterns.length,
      uncovered: uncoveredPatterns,
      total: dynamicPatterns.length,
    },
  };

  for (const localeName of localeNames) {
    const missing = [];
    for (const [key, files] of staticKeys) {
      if (getByPath(locales[localeName], key) === undefined) {
        missing.push({ key, usedIn: [...files].slice(0, 3) });
      }
    }
    report.missingKeys[localeName] = missing;
  }

  for (const localeName of localeNames) {
    if (localeName === config.primaryLocale) {
      continue;
    }

    const missing = [];
    for (const key of primaryKeys) {
      if (!localeKeys[localeName].has(key)) {
        missing.push(key);
      }
    }

    const extra = [];
    for (const key of localeKeys[localeName]) {
      if (!primaryKeys.has(key)) {
        extra.push(key);
      }
    }

    report.asymmetricKeys[localeName] = { missing, extra };
  }

  const literalSet = extractQuotedKeyLiterals(sourceCorpus);
  for (const localeName of localeNames) {
    const orphans = [];
    const isCoveredKey = (candidate) => {
      if (staticKeys.has(candidate)) {
        return true;
      }
      if (coveredPatterns.some((pattern) => patternMatchesKey(pattern, candidate))) {
        return true;
      }
      if (preservedPatterns.some((pattern) => pattern.test(candidate))) {
        return true;
      }
      return false;
    };

    for (const key of localeKeys[localeName]) {
      if (isCoveredKey(key)) {
        continue;
      }

      // 若为数组父键（如 common.weekdays），当任一索引元素（如 common.weekdays.0）被覆盖时，父键亦视为有效
      const value = getByPath(locales[localeName], key);
      if (
        Array.isArray(value) &&
        value.some((_, index) => isCoveredKey(`${key}.${index}`))
      ) {
        continue;
      }

      orphans.push(key);
    }
    report.orphanKeys[localeName] = orphans;
    report.orphanBreakdown[localeName] = classifyOrphanKeys(orphans, literalSet);
  }

  for (const key of primaryKeys) {
    const paramsPerLocale = {};
    let hasInconsistency = false;
    let referenceParams = null;

    for (const localeName of localeNames) {
      const value = getByPath(locales[localeName], key);
      const params = extractParams(value);
      paramsPerLocale[localeName] = [...params];

      if (referenceParams === null) {
        referenceParams = params;
      } else if (
        params.size !== referenceParams.size ||
        ![...params].every((param) => referenceParams.has(param))
      ) {
        hasInconsistency = true;
      }
    }

    if (hasInconsistency) {
      report.paramMismatches.push({ key, locales: paramsPerLocale });
    }
  }

  for (const localeName of localeNames) {
    const empties = [];
    for (const key of localeKeys[localeName]) {
      const value = getByPath(locales[localeName], key);
      if (value === '' || value === null || value === undefined) {
        empties.push(key);
      }
    }
    report.emptyValues[localeName] = empties;
  }

  return report;
}

export function createJsonReport({
  localeNames,
  localeKeys,
  staticKeys,
  dynamicPatterns,
  report,
  elapsed,
  timestamp,
}) {
  return {
    timestamp,
    elapsedMs: elapsed,
    summary: {
      locales: localeNames,
      staticKeysFound: staticKeys.size,
      dynamicPatternsFound: dynamicPatterns.length,
      totalLocaleKeys: Object.fromEntries(localeNames.map((name) => [name, localeKeys[name].size])),
    },
    missingKeys: Object.fromEntries(
      localeNames.map((name) => [name, report.missingKeys[name].map((item) => item.key)])
    ),
    asymmetricKeys: report.asymmetricKeys,
    orphanKeys: report.orphanKeys,
    orphanBreakdown: Object.fromEntries(
      localeNames.map((name) => [
        name,
        {
          literalReferencedCount: report.orphanBreakdown?.[name]?.literalReferenced?.length || 0,
          highConfidenceDeadCount: report.orphanBreakdown?.[name]?.highConfidenceDead?.length || 0,
          highConfidenceDead: report.orphanBreakdown?.[name]?.highConfidenceDead || [],
        },
      ])
    ),
    emptyValues: report.emptyValues,
    paramMismatches: report.paramMismatches,
    fallbackAntiPatterns: report.fallbackAntiPatterns || [],
    dynamicAnalysis: report.dynamicAnalysis,
  };
}

export function evaluateReport(report, localeNames, strict, options = {}) {
  const maxHighConfidenceDead =
    options.maxHighConfidenceDead !== undefined ? options.maxHighConfidenceDead : 0;

  const hasMissing = localeNames.some((name) => (report.missingKeys?.[name]?.length || 0) > 0);
  const hasAsymmetric = Object.values(report.asymmetricKeys || {}).some(
    (value) => (value.missing?.length || 0) > 0 || (value.extra?.length || 0) > 0
  );
  const hasParamMismatches = (report.paramMismatches?.length || 0) > 0;
  const hasEmpty = localeNames.some((name) => (report.emptyValues?.[name]?.length || 0) > 0);
  const hasUncoveredDynamic = (report.dynamicAnalysis?.uncovered?.length || 0) > 0;
  const hasFallbackAntiPatterns = (report.fallbackAntiPatterns?.length || 0) > 0;
  const hasHighConfidenceDead =
    maxHighConfidenceDead !== null &&
    localeNames.some(
      (name) =>
        (report.orphanBreakdown?.[name]?.highConfidenceDead?.length || 0) > maxHighConfidenceDead
    );
  const hasOrphans =
    strict && localeNames.some((name) => (report.orphanKeys?.[name]?.length || 0) > 0);

  return {
    hasMissing,
    hasAsymmetric,
    hasParamMismatches,
    hasEmpty,
    hasUncoveredDynamic,
    hasFallbackAntiPatterns,
    hasHighConfidenceDead,
    hasOrphans,
    hasIssues:
      hasMissing ||
      hasAsymmetric ||
      hasParamMismatches ||
      hasEmpty ||
      hasUncoveredDynamic ||
      hasFallbackAntiPatterns ||
      hasHighConfidenceDead ||
      hasOrphans,
  };
}

export function printReport({
  report,
  localeNames,
  staticKeys,
  localeKeys,
  dynamicPatterns,
  elapsed,
  strict,
  maxHighConfidenceDead = 0,
  colors,
  log,
}) {
  const line = '─'.repeat(60);

  log('');
  log(colors.cyan(`╔${'═'.repeat(58)}╗`));
  log(
    `${colors.cyan('║')}  ${colors.bold('🌐 kk-life i18n 完整性审计报告')}                        ${colors.cyan('║')}`
  );
  log(`${colors.cyan(`╚${'═'.repeat(58)}╝`)}`);
  log('');

  log(colors.bold('📊 概览'));
  log(colors.dim(line));
  log(`  语言包数量:    ${colors.cyan(localeNames.length)} (${localeNames.join(', ')})`);
  log(`  静态键总数:    ${colors.cyan(staticKeys.size)}`);
  log(`  动态模式总数:  ${colors.cyan(dynamicPatterns.length)}`);
  for (const name of localeNames) {
    log(`  ${name} 键位总数: ${colors.cyan(localeKeys[name].size)}`);
  }
  log(`  耗时:          ${colors.dim(`${elapsed}ms`)}`);
  log('');

  const totalMissing = localeNames.reduce((sum, name) => sum + report.missingKeys[name].length, 0);
  if (totalMissing === 0) {
    log(`${colors.green('✅ 缺失键检查')} — 所有源码中的 t() 调用均已在语言包中定义`);
    log('');
  } else {
    log(`${colors.red('❌ 缺失键检查')} — 源码中使用但语言包中缺失的键:`);
    log(colors.dim(line));
    for (const name of localeNames) {
      const missing = report.missingKeys[name];
      if (missing.length === 0) {
        log(`  ${colors.green('✓')} ${name}: 全部覆盖`);
        continue;
      }

      log(`  ${colors.red('✗')} ${name}: 缺失 ${colors.red(missing.length)} 个键`);
      for (const { key, usedIn } of missing) {
        log(`    ${colors.yellow('→')} ${colors.bold(key)}`);
        log(`      ${colors.dim(`使用于: ${usedIn.join(', ')}`)}`);
      }
    }
    log('');
  }

  const totalAsymmetric = Object.values(report.asymmetricKeys).reduce(
    (sum, data) => sum + (data.missing?.length || 0) + (data.extra?.length || 0),
    0
  );
  if (totalAsymmetric === 0) {
    log(`${colors.green('✅ 跨语言对称性')} — 所有语言包键位完全同步`);
    log('');
  } else {
    log(`${colors.red('❌ 跨语言对称性')} — 语言包之间键位不一致:`);
    log(colors.dim(line));
    for (const [name, data] of Object.entries(report.asymmetricKeys)) {
      if (data.missing?.length > 0) {
        log(
          `  ${colors.red('✗')} ${name} 缺失 (${colors.cyan('zh-CN')} 中有): ${colors.red(
            data.missing.length
          )} 个`
        );
        data.missing.slice(0, 10).forEach((key) => log(`    ${colors.yellow('→')} ${key}`));
        if (data.missing.length > 10) {
          log(`    ${colors.dim(`... 还有 ${data.missing.length - 10} 个`)}`);
        }
      }
      if (data.extra?.length > 0) {
        log(
          `  ${colors.red('✗')} ${name} 多余 (${colors.cyan('zh-CN')} 中没有): ${colors.red(
            data.extra.length
          )} 个`
        );
        data.extra.slice(0, 10).forEach((key) => log(`    ${colors.yellow('→')} ${key}`));
        if (data.extra.length > 10) {
          log(`    ${colors.dim(`... 还有 ${data.extra.length - 10} 个`)}`);
        }
      }
    }
    log('');
  }

  if (report.paramMismatches.length === 0) {
    log(`${colors.green('✅ 插值参数一致性')} — 所有 {param} 占位符跨语言一致`);
    log('');
  } else {
    log(`${colors.red('❌ 插值参数不一致')} — 以下键的 {param} 占位符跨语言不同:`);
    log(colors.dim(line));
    for (const { key, locales: localeParams } of report.paramMismatches.slice(0, 15)) {
      log(`  ${colors.yellow('→')} ${colors.bold(key)}`);
      for (const [locale, params] of Object.entries(localeParams)) {
        log(`    ${locale}: {${params.join(', ') || colors.dim('无')}}`);
      }
    }
    if (report.paramMismatches.length > 15) {
      log(`  ${colors.dim(`... 还有 ${report.paramMismatches.length - 15} 个`)}`);
    }
    log('');
  }

  const totalEmpty = localeNames.reduce((sum, name) => sum + report.emptyValues[name].length, 0);
  if (totalEmpty === 0) {
    log(`${colors.green('✅ 空值检测')} — 无空翻译值`);
    log('');
  } else {
    log(`${colors.red('❌ 空值检测')} — 以下键的翻译值为空:`);
    log(colors.dim(line));
    for (const name of localeNames) {
      const empties = report.emptyValues[name];
      if (empties.length > 0) {
        log(`  ${name}: ${colors.red(empties.length)} 个空值`);
        empties.slice(0, 5).forEach((key) => log(`    ${colors.dim(`→ ${key}`)}`));
        if (empties.length > 5) {
          log(`    ${colors.dim(`... 还有 ${empties.length - 5} 个`)}`);
        }
      }
    }
    log('');
  }

  const fallbackAntiPatterns = report.fallbackAntiPatterns || [];
  if (fallbackAntiPatterns.length === 0) {
    log(`${colors.green('✅ 反模式检查')} — 无禁用的 t('k') || 'fallback' 写法`);
    log('');
  } else {
    log(`${colors.red('❌ 反模式检查')} — 检测到禁用的 t('k') || 'fallback' 写法（请改用 t('k', 'fallback')）:`);
    log(colors.dim(line));
    for (const item of fallbackAntiPatterns.slice(0, 15)) {
      log(`  ${colors.red('✗')} ${item.file}:${item.line}  ${colors.dim(item.snippet)}`);
    }
    if (fallbackAntiPatterns.length > 15) {
      log(`  ${colors.dim(`... 还有 ${fallbackAntiPatterns.length - 15} 处`)}`);
    }
    log('');
  }

  const totalOrphans = localeNames.reduce((sum, name) => sum + report.orphanKeys[name].length, 0);
  const maxDeadExceeded =
    maxHighConfidenceDead !== null &&
    localeNames.some(
      (name) =>
        (report.orphanBreakdown?.[name]?.highConfidenceDead?.length || 0) > maxHighConfidenceDead
    );

  if (totalOrphans === 0) {
    log(`${colors.green('✅ 孤儿键与死键棘轮检查')} — 所有语言包键位均有有效引用`);
    log('');
  } else {
    const icon = strict || maxDeadExceeded ? colors.red('❌') : colors.green('✅');
    const title = maxDeadExceeded
      ? `孤儿键与死键棘轮检查（高置信死键超出上限 ${maxHighConfidenceDead}）`
      : '孤儿键与死键棘轮检查';
    log(`${icon} ${colors.bold(title)} — 语言包中未直接 t() 引用的键分类统计:`);
    log(colors.dim(line));
    for (const name of localeNames) {
      const orphans = report.orphanKeys[name];
      if (orphans.length > 0) {
        const breakdown = report.orphanBreakdown?.[name];
        const deadCount = breakdown?.highConfidenceDead?.length || 0;
        const literalCount = breakdown?.literalReferenced?.length || 0;
        const detail = `（配置/后端字面量引用 ${literalCount} 个，高置信死键 ${deadCount} 个，上限 ${maxHighConfidenceDead ?? '不限'}）`;
        const countColor = deadCount > (maxHighConfidenceDead ?? Infinity) ? colors.red : colors.cyan;
        log(`  ${name}: ${countColor(orphans.length)} 个间接引用/待查键${detail}`);
        const sample = deadCount > 0 ? breakdown.highConfidenceDead : orphans;
        sample.slice(0, 10).forEach((key) => log(`    ${colors.dim(`→ ${key}`)}`));
        if (sample.length > 10) {
          log(`    ${colors.dim(`... 还有 ${sample.length - 10} 个`)}`);
        }
      }
    }
    log('');
  }

  const dynamicAnalysis = report.dynamicAnalysis;
  if (dynamicAnalysis.total > 0) {
    const dynIcon = dynamicAnalysis.uncovered.length > 0 ? colors.red('❌') : colors.green('✅');
    log(`${dynIcon} ${colors.bold('动态键分析')}`);
    log(colors.dim(line));
    log(`  已覆盖模式: ${colors.green(dynamicAnalysis.covered)} / ${dynamicAnalysis.total}`);
    if (dynamicAnalysis.uncovered.length > 0) {
      log(`  未覆盖模式: ${colors.red(dynamicAnalysis.uncovered.length)}`);
      dynamicAnalysis.uncovered.slice(0, 10).forEach((pattern) => {
        log(
          `    ${colors.red('→')} t(\`${pattern.template}\`)  at ${pattern.file}:${pattern.line}`
        );
      });
    }
    log('');
  }

  log(colors.dim(line));
  const status = evaluateReport(report, localeNames, strict, { maxHighConfidenceDead });
  if (!status.hasIssues) {
    log(`${colors.green(colors.bold('🎉 全部检查通过!'))} ${colors.dim(`(${elapsed}ms)`)}`);
  } else {
    log(`${colors.red(colors.bold('🚨 存在问题需要修复'))} ${colors.dim(`(${elapsed}ms)`)}`);
  }
  log('');
}

export function generateFixReport(report, localeNames, locales, options = {}) {
  const config = options.config || createConfig(options.root || DEFAULT_ROOT);
  const fsModule = options.fsModule || fs;
  const pathModule = options.pathModule || path;
  const root = options.root || DEFAULT_ROOT;
  const colors = options.colors || createColorTools(true);
  const log = options.log || (() => {});
  const createTimestamp = options.createTimestamp || (() => new Date().toISOString());
  const lines = ['# i18n 修复建议报告', `> 生成时间: ${createTimestamp()}`, ''];

  for (const name of localeNames) {
    const missing = report.missingKeys[name];
    if (missing.length === 0) {
      continue;
    }

    lines.push(`## ${name} — 缺失键 (${missing.length})`, '');
    lines.push('```javascript');
    lines.push('// 将以下键添加到对应的语言包文件中');
    for (const { key } of missing) {
      lines.push(`// ${key}: '${key.split('.').pop()}',  // TODO: 翻译`);
    }
    lines.push('```', '');
  }

  for (const [name, data] of Object.entries(report.asymmetricKeys)) {
    if (data.missing?.length > 0) {
      lines.push(`## ${name} — 从 ${config.primaryLocale} 同步缺失 (${data.missing.length})`, '');
      lines.push('```');
      for (const key of data.missing) {
        const value = getByPath(locales[config.primaryLocale], key);
        lines.push(`${key}: ${JSON.stringify(value)}  // 需翻译`);
      }
      lines.push('```', '');
    }
    if (data.extra?.length > 0) {
      lines.push(`## ${name} — ${config.primaryLocale} 中不存在的多余键 (${data.extra.length})`, '');
      lines.push('```');
      for (const key of data.extra) {
        lines.push(`// 删除或补齐主语言: ${key}`);
      }
      lines.push('```', '');
    }
  }

  for (const name of localeNames) {
    const orphans = report.orphanKeys[name];
    if (orphans?.length > 0) {
      lines.push(`## ${name} — 建议清理的孤儿键 (${orphans.length})`, '');
      lines.push('```javascript');
      lines.push('// 以下键在源码中未发现明确的引用，可考虑移除（注意是否有隐式动态调用）：');
      for (const key of orphans.slice(0, 50)) {
        lines.push(`// ${key}`);
      }
      if (orphans.length > 50) {
        lines.push(`// ... 还有 ${orphans.length - 50} 个未显示`);
      }
      lines.push('```', '');
    }
  }

  const uncovered = report.dynamicAnalysis?.uncovered;
  if (uncovered?.length > 0) {
    lines.push(`## ❌ 动态模版未覆盖 (${uncovered.length})`, '');
    lines.push('```javascript');
    lines.push('// 以下 t(`...`) 动态调用在语言包中没有匹配到可能对应的前/后半段组合：');
    for (const pattern of uncovered.slice(0, 50)) {
      lines.push(`// t(\`${pattern.template}\`)  -> file: ${pattern.file}:${pattern.line}`);
    }
    lines.push('```', '');
  }

  const antiPatterns = report.fallbackAntiPatterns || [];
  if (antiPatterns.length > 0) {
    lines.push(`## ❌ 禁用的 t('k') || 'fallback' 反模式 (${antiPatterns.length})`, '');
    lines.push('```javascript');
    for (const item of antiPatterns.slice(0, 50)) {
      lines.push(`// ${item.file}:${item.line} -> ${item.snippet}`);
    }
    lines.push('```', '');
  }

  const reportPath = pathModule.join(root, 'i18n-fix-report.md');
  fsModule.writeFileSync(reportPath, lines.join('\n'), 'utf8');
  log(`${colors.green('📝')} 修复建议已写入 ${colors.cyan(reportPath)}`);
  return reportPath;
}

export async function runI18nAuditCli(options = {}) {
  const root = options.root || DEFAULT_ROOT;
  const argv = options.argv || process.argv.slice(2);
  const cli = parseCliArgs(argv, { isTTY: options.isTTY ?? process.stdout.isTTY });
  const config = options.config || createConfig(root);
  const colors = options.colors || createColorTools(cli.noColor);
  const fsModule = options.fsModule || fs;
  const bundleAndLoadImpl =
    options.bundleAndLoadImpl ||
    ((filePath) =>
      bundleAndLoad(filePath, {
        buildImpl: options.buildImpl,
        requireFn: options.requireFn || DEFAULT_REQUIRE,
      }));
  const writeStdout = options.writeStdout || ((text) => process.stdout.write(text));
  const writeStderr = options.writeStderr || ((text) => process.stderr.write(text));
  const log = options.log || ((line) => writeStdout(`${line}\n`));
  const now = options.now || (() => Date.now());
  const createTimestamp = options.createTimestamp || (() => new Date().toISOString());

  try {
    const startTime = now();
    const locales = {};
    const localeKeys = {};

    for (const [name, entryPath] of Object.entries(config.locales)) {
      locales[name] = await bundleAndLoadImpl(entryPath);
      localeKeys[name] = new Set(flattenKeys(locales[name]));
    }

    const localeNames = Object.keys(locales);
    const { staticKeys, dynamicPatterns, fallbackAntiPatterns, sourceCorpus } = scanSourceKeys({
      config,
      fsModule,
      pathModule: path,
      root,
    });

    const allKeysUnion = new Set();
    for (const keys of Object.values(localeKeys)) {
      for (const key of keys) {
        allKeysUnion.add(key);
      }
    }

    const { coveredPatterns, uncoveredPatterns } = analyzeDynamicKeys(dynamicPatterns, [
      ...allKeysUnion,
    ]);
    const report = buildAuditReport({
      locales,
      localeKeys,
      staticKeys,
      dynamicPatterns,
      coveredPatterns,
      uncoveredPatterns,
      fallbackAntiPatterns,
      sourceCorpus,
      config,
    });
    const elapsed = now() - startTime;
    const maxHighConfidenceDead =
      config.maxHighConfidenceDead !== undefined ? config.maxHighConfidenceDead : 0;

    if (cli.jsonMode) {
      writeStdout(
        `${JSON.stringify(
          createJsonReport({
            localeNames,
            localeKeys,
            staticKeys,
            dynamicPatterns,
            report,
            elapsed,
            timestamp: createTimestamp(),
          }),
          null,
          2
        )}\n`
      );
    } else {
      printReport({
        report,
        localeNames,
        staticKeys,
        localeKeys,
        dynamicPatterns,
        elapsed,
        strict: cli.strict,
        maxHighConfidenceDead,
        colors,
        log,
      });
    }

    const status = evaluateReport(report, localeNames, cli.strict, { maxHighConfidenceDead });
    if (cli.fixReport && status.hasIssues) {
      generateFixReport(report, localeNames, locales, {
        config,
        fsModule,
        pathModule: path,
        root,
        colors,
        log,
        createTimestamp,
      });
    }

    return status.hasIssues ? 1 : 0;
  } catch (error) {
    writeStderr(`${colors.red('脚本执行失败:')} ${error}\n`);
    return 2;
  }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  process.exitCode = await runI18nAuditCli();
}
