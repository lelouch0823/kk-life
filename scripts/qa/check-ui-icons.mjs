#!/usr/bin/env node
/**
 * 静态 AppIcon 图标注册完整性校验门禁
 *
 * 自动兼容 Wave 1B 抽离的 `src/components/ui/icon-registry.ts` 与存量 `src/components/ui/AppIcon.vue`，
 * 扫描 `src/` 全部生产 `.vue` / 配置元数据中的静态图标名称引用，防止传入未注册图标名静默回退占位圆圈。
 *
 * 用法：
 *   node scripts/qa/check-ui-icons.mjs           # 严格模式：发现未注册静态图标名返回 exit 1
 *   node scripts/qa/check-ui-icons.mjs --warn    # 告警模式：输出缺失清单但返回 exit 0
 *   node scripts/qa/check-ui-icons.mjs --json    # JSON 结构化输出
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const IGNORED_DIRS = new Set(['__tests__', '__mocks__', 'node_modules', 'dist']);

const normalizePath = (filePath) => filePath.replace(/\\/g, '/');

function walkFiles(dir, extensions, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkFiles(fullPath, extensions, out);
    } else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) {
      out.push(fullPath);
    }
  }
  return out;
}

/**
 * 从 icon-registry.ts 或 AppIcon.vue 的图标字典对象中提取全部已注册图标键名。
 */
function extractIconKeysFromObjectBlock(source) {
  const names = new Set();
  // 匹配字典块内缩进 2 格的顶层 key，如 `'x-mark': {` 或 `folder: {`
  // 需先定位图标定义对象起始位置（`ICON_REGISTRY` 或 `const icons =`）
  const anchorMatch = source.match(
    /(?:export\s+const\s+(?:ICON_REGISTRY|ICONS|icons)|const\s+(?:ICON_REGISTRY|ICONS|icons))\b[^=]*=\s*\{/
  );
  if (!anchorMatch || anchorMatch.index === undefined) {
    return names;
  }

  const startBrace = source.indexOf('{', anchorMatch.index);
  if (startBrace === -1) return names;

  let depth = 0;
  let endBrace = -1;
  let quote = null;
  let escaped = false;

  for (let i = startBrace; i < source.length; i += 1) {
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
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        endBrace = i;
        break;
      }
    }
  }

  const block = endBrace > startBrace ? source.slice(startBrace + 1, endBrace) : source.slice(startBrace + 1);
  // 跟踪大括号深度，仅收集深度 0（字典顶层）的 `key: {` 条目
  let innerDepth = 0;
  const lines = block.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (innerDepth === 0 && !trimmed.startsWith('//') && !trimmed.startsWith('*')) {
      const keyMatch = trimmed.match(/^(?:['"]([a-z0-9-]+)['"]|([a-z][a-z0-9-]*))\s*:\s*\{/);
      if (keyMatch) {
        names.add(keyMatch[1] || keyMatch[2]);
      }
    }
    // 更新深度（忽略字符串字面量内的大括号）
    let q = null;
    let esc = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (q) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === q) q = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        q = ch;
        continue;
      }
      if (ch === '/' && line[i + 1] === '/') break;
      if (ch === '{') innerDepth += 1;
      else if (ch === '}') innerDepth = Math.max(0, innerDepth - 1);
    }
  }

  return names;
}

export function loadRegisteredIconNames(rootDir = process.cwd()) {
  const candidates = [
    path.resolve(rootDir, 'src/components/ui/icon-registry.ts'),
    path.resolve(rootDir, 'src/components/ui/icon-registry.js'),
    path.resolve(rootDir, 'src/components/ui/AppIcon.vue'),
  ];
  const registered = new Set();
  const sourcesUsed = [];

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    const content = readFileSync(filePath, 'utf8');
    const keys = extractIconKeysFromObjectBlock(content);
    if (keys.size > 0) {
      for (const k of keys) registered.add(k);
      sourcesUsed.push(normalizePath(path.relative(rootDir, filePath)));
    }
  }

  return { registered, sourcesUsed };
}

function getLineNumber(source, index) {
  return source.slice(0, index).split(/\r?\n/).length;
}

/**
 * 提取单个源码文件中的静态图标名引用：
 * - `<AppIcon ... name="foo" ...>` / `<app-icon ... name="foo" ...>`
 * - `<AppIcon ... :name="'foo'" ...>` 及简单三元 `:name="cond ? 'a' : 'b'"`
 * - `src/config/admin-features.ts` 中的 `icon: 'foo'`
 */
export function extractStaticIconUsages(source, relativeFile) {
  const usages = [];
  const cleanedHtml = source.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));

  if (relativeFile.endsWith('.vue')) {
    const tagRe = /<(?:AppIcon|app-icon)\b([^>]*)>/g;
    for (const tagMatch of cleanedHtml.matchAll(tagRe)) {
      const attrs = tagMatch[1] || '';
      const tagStart = tagMatch.index ?? 0;

      // 1. 静态 name="foo"（排除 :name / v-bind:name）
      const staticAttrRe = /(?:^|[\s])name\s*=\s*["']([a-z0-9-]+)["']/g;
      for (const attrMatch of attrs.matchAll(staticAttrRe)) {
        usages.push({
          name: attrMatch[1],
          file: relativeFile,
          line: getLineNumber(cleanedHtml, tagStart + (attrMatch.index ?? 0)),
        });
      }

      // 2. 绑定 :name="'foo'" 或 :name="cond ? 'foo' : 'bar'"（仅当引号内字面量符合图标名规范且无前缀拼接）
      const bindAttrRe = /(?::|v-bind:)name\s*=\s*"([^"]+)"/g;
      for (const bindMatch of attrs.matchAll(bindAttrRe)) {
        const expr = bindMatch[1].trim();
        // 仅分析纯字面量或三元表达式，避免误把对象 key / 非图标字符串当图标名
        const pureLiteral = expr.match(/^'([a-z][a-z0-9-]*)'$/);
        if (pureLiteral) {
          usages.push({
            name: pureLiteral[1],
            file: relativeFile,
            line: getLineNumber(cleanedHtml, tagStart + (bindMatch.index ?? 0)),
          });
          continue;
        }
        const ternaryMatch = expr.match(/\?\s*'([a-z][a-z0-9-]*)'\s*:\s*'([a-z][a-z0-9-]*)'/);
        if (ternaryMatch) {
          const line = getLineNumber(cleanedHtml, tagStart + (bindMatch.index ?? 0));
          usages.push({ name: ternaryMatch[1], file: relativeFile, line });
          usages.push({ name: ternaryMatch[2], file: relativeFile, line });
        }
      }
    }
  }

  // 管理端功能元数据真源 icon 字段校验
  if (relativeFile === 'src/config/admin-features.ts') {
    const iconPropRe = /\bicon\s*:\s*['"]([a-z][a-z0-9-]*)['"]/g;
    for (const m of source.matchAll(iconPropRe)) {
      usages.push({
        name: m[1],
        file: relativeFile,
        line: getLineNumber(source, m.index ?? 0),
      });
    }
  }

  return usages;
}

export function scanUiIconReferences(rootDir = process.cwd()) {
  const { registered, sourcesUsed } = loadRegisteredIconNames(rootDir);
  const srcRoot = path.resolve(rootDir, 'src');
  const files = walkFiles(srcRoot, ['.vue', '.ts', '.js']);

  const missing = [];
  let totalChecked = 0;

  for (const absFile of files) {
    const relFile = normalizePath(path.relative(rootDir, absFile));
    if (
      relFile === 'src/components/ui/AppIcon.vue' ||
      relFile === 'src/components/ui/icon-registry.ts' ||
      relFile === 'src/components/ui/icon-registry.js'
    ) {
      continue;
    }

    const source = readFileSync(absFile, 'utf8');
    const usages = extractStaticIconUsages(source, relFile);
    totalChecked += usages.length;

    for (const usage of usages) {
      if (!registered.has(usage.name)) {
        missing.push(usage);
      }
    }
  }

  missing.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));

  return {
    registeredCount: registered.size,
    sourcesUsed,
    totalChecked,
    missing,
  };
}

export function runUiIconsCheck({
  rootDir = process.cwd(),
  warnOnly = false,
  jsonOutput = false,
} = {}) {
  const report = scanUiIconReferences(rootDir);

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
    return !warnOnly && report.missing.length > 0 ? 1 : 0;
  }

  if (report.registeredCount === 0) {
    console.error('[check-ui-icons] ERROR: could not load registered icons from icon-registry.ts or AppIcon.vue');
    return 1;
  }

  if (report.missing.length > 0) {
    const uniqueMissing = [...new Set(report.missing.map((m) => m.name))].sort();
    const level = warnOnly ? 'WARN' : 'ERROR';
    console.error(
      `[check-ui-icons] ${level}: found ${report.missing.length} unregistered AppIcon reference(s) (${uniqueMissing.length} unique names: ${uniqueMissing.join(', ')}):`
    );
    for (const item of report.missing) {
      console.error(`  - ${item.file}:${item.line} -> "${item.name}"`);
    }
    return warnOnly ? 0 : 1;
  }

  console.log(
    `[check-ui-icons] PASS (${report.totalChecked} static references verified against ${report.registeredCount} icons in ${report.sourcesUsed.join(', ')})`
  );
  return 0;
}

const isMain = fileURLToPath(import.meta.url) === path.resolve(process.argv[1] || '');
if (isMain) {
  const warnOnly = process.argv.includes('--warn');
  const jsonOutput = process.argv.includes('--json');
  process.exit(runUiIconsCheck({ warnOnly, jsonOutput }));
}
