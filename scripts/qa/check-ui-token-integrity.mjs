import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const normalizePath = (filePath) => filePath.replace(/\\/g, '/');

const SCAN_EXTENSIONS = ['.vue', '.js', '.mjs', '.ts', '.css'];
const IGNORED_DIRS = new Set(['__tests__', '__mocks__', 'node_modules', 'dist']);

// Tailwind v4 内置核心变量与 motion.css @keyframes 粒子动画参数（均自带 CSS fallback）
const BUILTIN_AND_KEYFRAME_RUNTIME_TOKENS = new Set([
  '--color-white',
  '--color-black',
  '--tx',
  '--ty',
]);

export const globalRules = [
  {
    id: 'ban-material-symbols',
    patterns: [/material-symbols-outlined/g],
    files: ['src'],
  },
  {
    id: 'ban-outfit-utility',
    patterns: [/font-\[Outfit\]/g],
    files: ['src'],
  },
  {
    id: 'ban-legacy-primary-hex',
    patterns: [/#ec5b13/gi],
    files: ['src'],
  },
  {
    id: 'ban-hardcoded-dark-primary-hex',
    patterns: [/#f97316/gi],
    files: ['src'],
    // 暗黑模式主题真源 themes.css 允许定义 --color-primary: #f97316，其余文件一律禁止硬编码
    excludeFiles: new Set(['src/styles/tokens/themes.css']),
  },
];

export const targetedRules = [
  {
    id: 'stats-chart-fallback',
    files: ['src/views/Stats.vue'],
    patterns: [/#ec5b13/gi, /#f97316/gi, /rgb\(236,\s*91,\s*19\)/g, /#ffffff/gi],
    requireExistingTargets: true,
  },
  {
    id: 'appchart-legacy-fallbacks',
    files: ['src/components/ui/AppChart.vue'],
    patterns: [/#3B82F6/g, /'Outfit'/g, /rgb\(59,\s*130,\s*246\)/g, /rgb\(139,\s*92,\s*246\)/g],
    requireExistingTargets: true,
  },
  {
    id: 'product-font-exceptions',
    files: [
      'src/components/product/ProductCreateModal.vue',
      'src/components/product/ProductDetail.vue',
      'src/components/product/ProductTable.vue',
      'src/components/product/VariantBatchBuilderModal.vue',
    ],
    patterns: [/font-\[Outfit\]/g],
    requireExistingTargets: true,
  },
  {
    id: 'space-product-detail-local-primary-palette',
    files: ['src/components/space/SpaceProductDetail.vue'],
    patterns: [/ring-\[var\(/g, /border-\[var\(/g, /bg-\[var\(/g, /shadow-\[var\(/g],
    requireExistingTargets: true,
  },
];

const readDirEntries = (dirPath) => {
  return readdirSync(dirPath, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    absolutePath: path.join(dirPath, entry.name),
    isDirectory: entry.isDirectory(),
  }));
};

const listFilesRecursively = (rootDir, relativeDir, extensions = SCAN_EXTENSIONS) => {
  const absoluteDir = path.resolve(rootDir, relativeDir);
  if (!existsSync(absoluteDir)) {
    return [];
  }

  const results = [];
  const stack = [absoluteDir];

  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readDirEntries(current)) {
      if (entry.isDirectory) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        stack.push(entry.absolutePath);
        continue;
      }

      const relativePath = normalizePath(path.relative(rootDir, entry.absolutePath));
      if (extensions.some((ext) => relativePath.endsWith(ext))) {
        results.push(relativePath);
      }
    }
  }

  return results.sort();
};

const isExplicitFileTarget = (target) => {
  const normalized = normalizePath(target);
  return SCAN_EXTENSIONS.some((ext) => normalized.endsWith(ext));
};

/**
 * 收集规则匹配文件；当靶向规则（或显式文件路径）不存在时不再静默返回 []，而是显式报错。
 */
export const collectRuleFiles = (rootDir, rule) => {
  const files = new Set();
  const missingTargets = [];
  const excludeFiles = rule.excludeFiles || new Set();

  for (const item of rule.files) {
    const normalizedItem = normalizePath(item);
    const absolutePath = path.resolve(rootDir, item);

    if (!existsSync(absolutePath)) {
      if (rule.requireExistingTargets || isExplicitFileTarget(normalizedItem)) {
        missingTargets.push(normalizedItem);
      }
      continue;
    }

    if (statSync(absolutePath).isFile()) {
      if (!excludeFiles.has(normalizedItem)) {
        files.add(normalizedItem);
      }
      continue;
    }

    for (const nested of listFilesRecursively(rootDir, item, SCAN_EXTENSIONS)) {
      if (!excludeFiles.has(nested)) {
        files.add(nested);
      }
    }
  }

  return { files: [...files].sort(), missingTargets };
};

/**
 * 剥离注释（CSS/JS 块注释、HTML 注释、JS 单行注释）并保留换行符，避免注释示例误报。
 */
export const stripCommentsPreserveLines = (source, isCssOnly = false) => {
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

    if (ch === "'" || ch === '"' || (!isCssOnly && ch === '`')) {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (!isCssOnly && source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      const stop = end === -1 ? source.length : end + 3;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }

    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }

    if (!isCssOnly && ch === '/' && next === '/') {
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
};

/**
 * 解析 src/styles/**\/*.css 与 src/ 内的运行时内联变量设置，构建已注册 CSS Token 真源白名单。
 */
export const collectRegisteredCssTokens = (rootDir) => {
  const globalTokens = new Set(BUILTIN_AND_KEYFRAME_RUNTIME_TOKENS);
  const styleFiles = listFilesRecursively(rootDir, 'src/styles', ['.css']);

  for (const relativeFile of styleFiles) {
    const raw = readFileSync(path.resolve(rootDir, relativeFile), 'utf8');
    const cleaned = stripCommentsPreserveLines(raw, true);

    for (const match of cleaned.matchAll(/(?<![a-zA-Z0-9_-])(--[a-zA-Z0-9_-]+)\s*:/g)) {
      globalTokens.add(match[1]);
    }
    for (const match of cleaned.matchAll(/@property\s+(--[a-zA-Z0-9_-]+)/g)) {
      globalTokens.add(match[1]);
    }
  }

  // 收集在组件内通过 style="--x: ..."、:style="{ '--x': ... }" 或 setProperty('--x', ...) 注入的合法运行时变量
  const runtimeInlineTokens = new Set();
  const srcFiles = listFilesRecursively(rootDir, 'src', SCAN_EXTENSIONS);
  for (const relativeFile of srcFiles) {
    if (relativeFile.startsWith('src/styles/')) continue;
    const raw = readFileSync(path.resolve(rootDir, relativeFile), 'utf8');
    const cleaned = stripCommentsPreserveLines(raw, relativeFile.endsWith('.css'));

    for (const match of cleaned.matchAll(/['"](--[a-zA-Z0-9_-]+)['"]\s*:/g)) {
      runtimeInlineTokens.add(match[1]);
    }
    for (const match of cleaned.matchAll(/setProperty\(\s*['"](--[a-zA-Z0-9_-]+)['"]/g)) {
      runtimeInlineTokens.add(match[1]);
    }
    for (const match of cleaned.matchAll(/\bstyle\s*=\s*"([^"]*)"/g)) {
      for (const propMatch of match[1].matchAll(/(?<![a-zA-Z0-9_-])(--[a-zA-Z0-9_-]+)\s*:/g)) {
        runtimeInlineTokens.add(propMatch[1]);
      }
    }
  }

  return { globalTokens, runtimeInlineTokens, styleFiles };
};

const collectFileLocalTokens = (cleanedSource) => {
  const localTokens = new Set();
  for (const match of cleanedSource.matchAll(/(?<![a-zA-Z0-9_-])(--[a-zA-Z0-9_-]+)\s*:/g)) {
    localTokens.add(match[1]);
  }
  for (const match of cleanedSource.matchAll(/@property\s+(--[a-zA-Z0-9_-]+)/g)) {
    localTokens.add(match[1]);
  }
  for (const match of cleanedSource.matchAll(/['"](--[a-zA-Z0-9_-]+)['"]\s*:/g)) {
    localTokens.add(match[1]);
  }
  for (const match of cleanedSource.matchAll(/setProperty\(\s*['"](--[a-zA-Z0-9_-]+)['"]/g)) {
    localTokens.add(match[1]);
  }
  return localTokens;
};

/**
 * 全局 CSS Token 白名单静态校验：拦截任何未在 src/styles/**\/*.css、本文件局部或运行时内联注册的 var(--*) / (--*) 引用。
 */
export const scanUnregisteredCssTokens = (rootDir) => {
  const { globalTokens, runtimeInlineTokens } = collectRegisteredCssTokens(rootDir);
  const srcFiles = listFilesRecursively(rootDir, 'src', SCAN_EXTENSIONS);
  const violations = [];

  // 匹配 CSS var(--token) 以及 Tailwind v4 工具类 shorthand（如 text-(--text-main)、hover:bg-(--bg-hover)）
  const tokenRefRe =
    /(?:\bvar\(\s*|(?:^|[\s"'`:!])(?:[a-z0-9-]+\/)?[a-z]+(?:-[a-z0-9]+)*-\(\s*)(--[a-zA-Z0-9_-]+)/g;

  for (const relativeFile of srcFiles) {
    const raw = readFileSync(path.resolve(rootDir, relativeFile), 'utf8');
    const cleaned = stripCommentsPreserveLines(raw, relativeFile.endsWith('.css'));
    const localTokens = collectFileLocalTokens(cleaned);

    for (const match of cleaned.matchAll(tokenRefRe)) {
      const token = match[1];
      if (globalTokens.has(token) || runtimeInlineTokens.has(token) || localTokens.has(token)) {
        continue;
      }

      const line = cleaned.slice(0, match.index ?? 0).split(/\r?\n/).length;
      violations.push({
        ruleId: 'ban-unregistered-css-token',
        file: relativeFile,
        line,
        pattern: 'registered-css-token-whitelist',
        snippet: `${token} (${match[0].trim()})`,
      });
    }
  }

  return violations;
};

/**
 * 拦截同一元素 class / :class 或同一 CSS 规则块内同时出现 text-(--text-inverse) 与 bg-(--color-overlay-*)，
 * 防止暗黑模式下 --text-inverse 翻转为深炭色与恒定暗幕叠出“黑底黑字”。
 */
export const scanOverlayInverseConflicts = (rootDir) => {
  const srcFiles = listFilesRecursively(rootDir, 'src', SCAN_EXTENSIONS);
  const violations = [];
  const inverseTextRe = /\btext-(?:\(--text-inverse\)|\[var\(--text-inverse\)\])/;
  const overlayBgRe = /\bbg-(?:\(--color-overlay-[a-z0-9-]+\)|\[var\(--color-overlay-[a-z0-9-]+\)\])/;

  for (const relativeFile of srcFiles) {
    const raw = readFileSync(path.resolve(rootDir, relativeFile), 'utf8');
    const cleaned = stripCommentsPreserveLines(raw, relativeFile.endsWith('.css'));

    // 1. 扫描 Vue/HTML 起始标签上的静态与动态 class 组合
    if (relativeFile.endsWith('.vue')) {
      const templateMatch = cleaned.match(/<template\b[^>]*>([\s\S]*)<\/template>/);
      if (templateMatch && templateMatch.index !== undefined) {
        const templateOffset = templateMatch.index;
        const templateSrc = templateMatch[0];
        const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;

        for (const tagMatch of templateSrc.matchAll(tagRe)) {
          const attrs = tagMatch[2] || '';
          const classSegments = [];
          const classAttrRe = /(?::|v-bind:)?class\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
          for (const attrMatch of attrs.matchAll(classAttrRe)) {
            classSegments.push(attrMatch[1] ?? attrMatch[2] ?? '');
          }
          if (classSegments.length === 0) continue;
          const combinedClasses = classSegments.join(' ');
          if (inverseTextRe.test(combinedClasses) && overlayBgRe.test(combinedClasses)) {
            const absoluteOffset = templateOffset + (tagMatch.index ?? 0);
            const line = cleaned.slice(0, absoluteOffset).split(/\r?\n/).length;
            violations.push({
              ruleId: 'ban-overlay-text-inverse',
              file: relativeFile,
              line,
              pattern: 'text-(--text-inverse) + bg-(--color-overlay-*)',
              snippet: `<${tagMatch[1]}> combines text-(--text-inverse) with bg-(--color-overlay-*); use text-(--color-overlay-ink)`,
            });
          }
        }
      }
    }

    // 2. 扫描 CSS 文件或 <style> 块内的同规则声明冲突
    const cssBlocks = [];
    if (relativeFile.endsWith('.css')) {
      cssBlocks.push({ text: cleaned, offset: 0 });
    } else if (relativeFile.endsWith('.vue')) {
      const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/g;
      for (const sm of cleaned.matchAll(styleRe)) {
        cssBlocks.push({ text: sm[1] || '', offset: (sm.index ?? 0) + sm[0].indexOf('>') + 1 });
      }
    }

    for (const block of cssBlocks) {
      const ruleBlockRe = /\{([^{}]*)\}/g;
      for (const bm of block.text.matchAll(ruleBlockRe)) {
        const body = bm[1] || '';
        const hasOverlayBg = /background(?:-color)?\s*:[^;]*var\(\s*--color-overlay-[a-z0-9-]+/i.test(
          body
        );
        const hasInverseColor = /(?:^|[;\s])color\s*:[^;]*var\(\s*--text-inverse\s*[,)]/i.test(
          body
        );
        if (hasOverlayBg && hasInverseColor) {
          const line = cleaned.slice(0, block.offset + (bm.index ?? 0)).split(/\r?\n/).length;
          violations.push({
            ruleId: 'ban-overlay-text-inverse',
            file: relativeFile,
            line,
            pattern: 'color: var(--text-inverse) + background: var(--color-overlay-*)',
            snippet: 'CSS block combines --text-inverse with --color-overlay-*; use --color-overlay-ink',
          });
        }
      }
    }

    // 3. 扫描 TS/JS 字符串字面量中的同串并现（如组件 class 映射表）
    if (relativeFile.endsWith('.ts') || relativeFile.endsWith('.js') || relativeFile.endsWith('.mjs')) {
      const strRe = /'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g;
      for (const sm of cleaned.matchAll(strRe)) {
        const text = sm[1] ?? sm[2] ?? sm[3] ?? '';
        if (inverseTextRe.test(text) && overlayBgRe.test(text)) {
          const line = cleaned.slice(0, sm.index ?? 0).split(/\r?\n/).length;
          violations.push({
            ruleId: 'ban-overlay-text-inverse',
            file: relativeFile,
            line,
            pattern: 'text-(--text-inverse) + bg-(--color-overlay-*)',
            snippet: 'Class string combines text-(--text-inverse) with bg-(--color-overlay-*); use text-(--color-overlay-ink)',
          });
        }
      }
    }
  }

  return violations;
};

const scanRule = (rootDir, rule) => {
  const violations = [];
  const { files, missingTargets } = collectRuleFiles(rootDir, rule);

  for (const missingFile of missingTargets) {
    violations.push({
      ruleId: rule.id,
      file: missingFile,
      line: 1,
      pattern: 'missing-targeted-file',
      snippet: `Targeted file does not exist: ${missingFile}`,
    });
  }

  for (const relativeFile of files) {
    const source = readFileSync(path.resolve(rootDir, relativeFile), 'utf8');
    for (const pattern of rule.patterns) {
      const regex = new RegExp(pattern.source, pattern.flags);
      let match = regex.exec(source);
      while (match) {
        const before = source.slice(0, match.index);
        const line = before.split(/\r?\n/).length;
        violations.push({
          ruleId: rule.id,
          file: relativeFile,
          line,
          pattern: pattern.toString(),
          snippet: match[0],
        });
        match = regex.exec(source);
      }
    }
  }
  return violations;
};

export const runUiTokenIntegrityCheck = (rootDir = process.cwd(), options = {}) => {
  const activeGlobalRules = options.globalRules || globalRules;
  const activeTargetedRules = options.targetedRules || targetedRules;

  const violations = [
    ...activeGlobalRules.flatMap((rule) => scanRule(rootDir, rule)),
    ...activeTargetedRules.flatMap((rule) => scanRule(rootDir, rule)),
    ...scanUnregisteredCssTokens(rootDir),
    ...scanOverlayInverseConflicts(rootDir),
  ];

  if (violations.length > 0) {
    console.error('UI token integrity check failed:');
    for (const violation of violations) {
      console.error(
        `- [${violation.ruleId}] ${violation.file}:${violation.line} matched ${violation.pattern} (${violation.snippet})`
      );
    }
    return 1;
  }

  console.log('UI token integrity check passed.');
  return 0;
};

const isMain = fileURLToPath(import.meta.url) === path.resolve(process.argv[1] || '');
if (isMain) {
  process.exit(runUiTokenIntegrityCheck());
}
