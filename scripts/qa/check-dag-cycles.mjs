#!/usr/bin/env node
/**
 * 全仓 ESM 模块依赖 DAG 环检测门禁（Tarjan 强连通分量算法）
 *
 * 扫描 `functions/`、`shared/` 与 `src/` 全部生产模块（`.js/.mjs/.ts/.vue`，
 * 排除 `__tests__`、`generated`、`dist` 与测试/声明文件），
 * 检测强连通分量（SCC > 1 或自环）。
 *
 * 用法：
 *   node scripts/qa/check-dag-cycles.mjs           # 严格模式：发现任意循环依赖返回 exit 1
 *   node scripts/qa/check-dag-cycles.mjs --warn    # 告警模式：输出循环依赖但不阻塞退出码
 *   node scripts/qa/check-dag-cycles.mjs --json    # JSON 结构化输出
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const DEFAULT_SCAN_ROOTS = ['functions', 'shared', 'src'];
const IGNORED_DIRS = new Set(['__tests__', '__mocks__', 'node_modules', 'generated', 'dist']);
const MODULE_EXTENSIONS = /\.(?:m?js|ts|vue)$/;
const TEST_OR_DECLARATION_FILE = /(?:\.(?:test|spec)\.[jt]sx?|\.d\.ts)$/;

function walkModuleFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkModuleFiles(path.join(dir, entry.name), out);
    } else if (
      entry.isFile() &&
      MODULE_EXTENSIONS.test(entry.name) &&
      !TEST_OR_DECLARATION_FILE.test(entry.name)
    ) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function stripComments(source) {
  return String(source || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function extractScriptFromVue(source) {
  const blocks = [];
  const scriptPattern = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of String(source || '').matchAll(scriptPattern)) {
    blocks.push(match[1]);
  }
  return blocks.join('\n');
}

export function extractStaticRelativeImports(source) {
  const cleaned = stripComments(source);
  const specifiers = new Set();
  const staticPattern =
    /(?:^|[\n;])\s*(?:import|export)\s+(?!type\b)(?:(?:[\s\S]*?\s+from\s+)|)['"](\.[^'"]+)['"]/g;
  for (const match of cleaned.matchAll(staticPattern)) {
    specifiers.add(match[1]);
  }
  return [...specifiers];
}

export function extractStaticModuleImports(source, { isVue = false } = {}) {
  const scriptSource = isVue ? extractScriptFromVue(source) : source;
  const cleaned = stripComments(scriptSource);
  const specifiers = new Set();
  const staticPattern =
    /(?:^|[\n;])\s*(?:import|export)\s+(?!type\b)(?:(?:[\s\S]*?\s+from\s+)|)['"]((?:\.|@\/|~\/)[^'"]+)['"]/g;
  for (const match of cleaned.matchAll(staticPattern)) {
    specifiers.add(match[1]);
  }
  return [...specifiers];
}

function resolveModuleSpecifier(fromFile, specifier, knownFileSet, rootDir) {
  let base;
  if (specifier.startsWith('@/')) {
    base = path.resolve(rootDir, 'src', specifier.slice(2));
  } else if (specifier.startsWith('~/')) {
    base = path.resolve(rootDir, specifier.slice(2));
  } else {
    base = path.resolve(path.dirname(fromFile), specifier);
  }

  const candidates = [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.ts`,
    `${base}.vue`,
    path.join(base, 'index.js'),
    path.join(base, 'index.ts'),
    path.join(base, 'index.vue'),
  ];
  for (const candidate of candidates) {
    if (knownFileSet.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * 构建生产模块依赖图并用 Tarjan SCC 检出全部循环依赖。
 *
 * @param {{ rootDir?: string, scanRoots?: string[] }} [options]
 * @returns {{ scannedFiles: number, cycles: string[][] }}
 */
export function detectDependencyCycles({
  rootDir = process.cwd(),
  scanRoots = DEFAULT_SCAN_ROOTS,
} = {}) {
  const root = path.resolve(rootDir);
  const files = scanRoots
    .flatMap((rel) => walkModuleFiles(path.resolve(root, rel)))
    .sort();
  const knownFileSet = new Set(files);

  const adjacency = new Map();
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const specs = extractStaticModuleImports(source, { isVue: file.endsWith('.vue') });
    const deps = [];
    for (const spec of specs) {
      const target = resolveModuleSpecifier(file, spec, knownFileSet, root);
      if (target) deps.push(target);
    }
    adjacency.set(file, [...new Set(deps)].sort());
  }

  // Tarjan's Strongly Connected Components
  let indexCounter = 0;
  const indices = new Map();
  const lowlink = new Map();
  const stack = [];
  const onStack = new Set();
  const rawCycles = [];

  function strongConnect(node) {
    indices.set(node, indexCounter);
    lowlink.set(node, indexCounter);
    indexCounter += 1;
    stack.push(node);
    onStack.add(node);

    const neighbors = adjacency.get(node) || [];
    for (const neighbor of neighbors) {
      if (!indices.has(neighbor)) {
        strongConnect(neighbor);
        lowlink.set(node, Math.min(lowlink.get(node), lowlink.get(neighbor)));
      } else if (onStack.has(neighbor)) {
        lowlink.set(node, Math.min(lowlink.get(node), indices.get(neighbor)));
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const component = [];
      let member;
      do {
        member = stack.pop();
        onStack.delete(member);
        component.push(member);
      } while (member !== node);

      const isSelfLoop =
        component.length === 1 && (adjacency.get(component[0]) || []).includes(component[0]);
      if (component.length > 1 || isSelfLoop) {
        rawCycles.push(
          component
            .map((absPath) => path.relative(root, absPath).split(path.sep).join('/'))
            .sort()
        );
      }
    }
  }

  for (const file of files) {
    if (!indices.has(file)) {
      strongConnect(file);
    }
  }

  rawCycles.sort((a, b) => a[0].localeCompare(b[0]));
  return {
    scannedFiles: files.length,
    cycles: rawCycles,
  };
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] || '').href;

if (isMain) {
  const warnOnly = process.argv.includes('--warn');
  const jsonOutput = process.argv.includes('--json');
  const rootsFlagIndex = process.argv.indexOf('--roots');
  const scanRoots =
    rootsFlagIndex !== -1 && process.argv[rootsFlagIndex + 1]
      ? process.argv[rootsFlagIndex + 1]
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : DEFAULT_SCAN_ROOTS;
  const report = detectDependencyCycles({ scanRoots });

  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(!warnOnly && report.cycles.length > 0 ? 1 : 0);
  }

  if (report.cycles.length > 0) {
    const level = warnOnly ? 'WARN' : 'ERROR';
    console.error(
      `[dag-cycles] ${level}: found ${report.cycles.length} dependency cycle(s) across ${report.scannedFiles} files:`
    );
    for (const [idx, cycle] of report.cycles.entries()) {
      console.error(`  ${idx + 1}. ${cycle.join(' <-> ')}`);
    }
    process.exit(warnOnly ? 0 : 1);
  }

  console.log(`[dag-cycles] OK (0 cycles across ${report.scannedFiles} files)`);
}
