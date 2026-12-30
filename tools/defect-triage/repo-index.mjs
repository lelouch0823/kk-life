/**
 * tools/defect-triage/repo-index.mjs
 *
 * 仓库静态只读索引（纯 Node ESM，零第三方依赖）。
 * - 同步扫描、绝不写文件、不跟随符号链接目录；
 * - 所有路径均为相对 repoRoot 的 POSIX 风格 `/` 分隔路径；
 * - 提供防幻觉路径过滤工具，确保 AI 引用的文件/文档在仓库中真实存在。
 */

import fs from 'node:fs';
import path from 'node:path';

import { isTestFilePath, normalizeRelPath } from './protected-paths.mjs';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.wrangler',
  '.defect-triage',
  'dist',
  'coverage',
  'miniprogram_npm',
  '__tests__',
]);

const ROUTE_REGEX = /app\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]+)['"`]/gi;
const SERVICE_CLASS_REGEX = /export\s+class\s+([A-Za-z0-9_]+)/;
const DOC_TITLE_REGEX = /^#\s+(.+)$/m;

/**
 * 只读遍历目录下的文件，返回相对 repoRoot 的 POSIX 路径。
 */
function walkFiles(repoRoot, relDir, { ext, maxDepth = 20, depth = 0, skipTests = true } = {}) {
  if (depth > maxDepth) return [];
  const absDir = path.resolve(repoRoot, relDir);
  let entries = [];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const out = [];
  for (const entry of entries) {
    // 不跟随任何符号链接，防止目录逃逸或循环
    if (entry.isSymbolicLink()) continue;
    const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      out.push(
        ...walkFiles(repoRoot, childRel, { ext, maxDepth, depth: depth + 1, skipTests })
      );
    } else if (entry.isFile()) {
      if (ext && !entry.name.toLowerCase().endsWith(ext)) continue;
      if (skipTests && (isTestFilePath(childRel) || /\.(?:test|spec)\./i.test(entry.name))) {
        continue;
      }
      out.push(childRel);
    }
  }
  return out;
}

function readHeadTitle(absFile, fallbackTitle) {
  try {
    const fd = fs.openSync(absFile, 'r');
    try {
      const buf = Buffer.alloc(2000);
      const bytesRead = fs.readSync(fd, buf, 0, 2000, 0);
      const text = buf.toString('utf8', 0, bytesRead);
      const match = text.match(DOC_TITLE_REGEX);
      if (match && match[1].trim()) return match[1].trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // 读取失败回退文件名
  }
  return fallbackTitle;
}

export function buildRepositoryIndex(repoRoot, options = {}) {
  const root = path.resolve(repoRoot || process.cwd());
  const maxRoutes = Number(options.maxRoutes) > 0 ? Number(options.maxRoutes) : 300;
  const maxServices = Number(options.maxServices) > 0 ? Number(options.maxServices) : 200;
  const maxViews = Number(options.maxViews) > 0 ? Number(options.maxViews) : 300;
  const maxDocs = Number(options.maxDocs) > 0 ? Number(options.maxDocs) : 200;

  // 1. Routes
  const routes = [];
  const seenRoutes = new Set();
  const routeFiles = walkFiles(root, 'functions/lib/hono/routes', { ext: '.js' });
  for (const file of routeFiles) {
    if (routes.length >= maxRoutes) break;
    let content = '';
    try {
      content = fs.readFileSync(path.resolve(root, file), 'utf8');
    } catch {
      continue;
    }
    ROUTE_REGEX.lastIndex = 0;
    let m;
    while ((m = ROUTE_REGEX.exec(content)) !== null) {
      const method = m[1].toUpperCase();
      const routePath = m[2];
      const key = `${method} ${routePath}`;
      if (seenRoutes.has(key)) continue;
      seenRoutes.add(key);
      routes.push({ method, path: routePath, file });
      if (routes.length >= maxRoutes) break;
    }
  }

  // 2. Services
  const services = [];
  const serviceFiles = walkFiles(root, 'functions/services', {
    ext: '.js',
    skipTests: true,
  }).filter((f) => !f.includes('/consumers/__tests__'));
  for (const file of serviceFiles) {
    if (services.length >= maxServices) break;
    let name = path.basename(file, '.js');
    try {
      const content = fs.readFileSync(path.resolve(root, file), 'utf8');
      const m = content.match(SERVICE_CLASS_REGEX);
      if (m) name = m[1];
    } catch {
      // 读取失败使用文件名
    }
    services.push({ name, file });
  }

  // 3. Views（src/views 与 src/components 下 .vue）
  const views = [];
  const viewFiles = [
    ...walkFiles(root, 'src/views', { ext: '.vue' }),
    ...walkFiles(root, 'src/components', { ext: '.vue' }),
  ];
  for (const file of viewFiles) {
    if (views.length >= maxViews) break;
    views.push({ name: path.basename(file, '.vue'), file });
  }

  // 4. Docs（优先根级与正式手册文档，archive 文档排后防挤占上限）
  const rawDocPaths = [
    ...walkFiles(root, 'docs', { ext: '.md', maxDepth: 3, skipTests: false }),
    ...['README.md', 'AGENTS.md'].filter((name) => {
      try {
        return fs.statSync(path.resolve(root, name)).isFile();
      } catch {
        return false;
      }
    }),
  ];
  const prioritizedDocPaths = rawDocPaths.sort((a, b) => {
    const score = (p) => (p.startsWith('docs/archive/') ? 2 : p.startsWith('docs/') && p.split('/').length === 2 ? 0 : 1);
    return score(a) - score(b) || a.localeCompare(b);
  });
  const docs = [];
  for (const relPath of prioritizedDocPaths) {
    if (docs.length >= maxDocs) break;
    const fallback = path.basename(relPath, '.md');
    const title = readHeadTitle(path.resolve(root, relPath), fallback);
    docs.push({ path: relPath, title });
  }

  return {
    generatedAt: Date.now(),
    counts: {
      routes: routes.length,
      services: services.length,
      views: views.length,
      docs: docs.length,
    },
    routes,
    services,
    views,
    docs,
  };
}

export function formatIndexForPrompt(index, maxChars = 12000) {
  const safe = index || {};
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 12000;
  const perSection = Math.max(80, Math.floor((limit - 12) / 4));

  const sectionText = (title, lines) => {
    const text = [`${title} (${lines.length}):`, ...lines].join('\n');
    return text.length > perSection ? text.slice(0, perSection) : text;
  };

  const text = [
    sectionText(
      'Routes',
      (safe.routes || []).map((r) => `- ${r.method} ${r.path} [${r.file}]`)
    ),
    sectionText(
      'Services',
      (safe.services || []).map((s) => `- ${s.name} [${s.file}]`)
    ),
    sectionText(
      'Views',
      (safe.views || []).map((v) => `- ${v.name} [${v.file}]`)
    ),
    sectionText(
      'Docs',
      (safe.docs || []).map((d) => `- ${d.path} | ${d.title}`)
    ),
  ].join('\n\n');

  return text.length > limit ? text.slice(0, limit) : text;
}

function isPathInsideRoot(abs, rootAbs) {
  return abs !== rootAbs && abs.startsWith(rootAbs + path.sep);
}

export function filterExistingPaths(
  paths = [],
  repoRoot,
  { maxItems = 20, onlyTestFiles = false } = {}
) {
  if (!Array.isArray(paths) || !repoRoot) return [];
  const rootAbs = path.resolve(repoRoot);
  const limit = Number.isFinite(maxItems) && maxItems > 0 ? maxItems : 20;
  const result = [];
  const seen = new Set();

  for (const item of paths) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const rel = normalizeRelPath(item);
    if (!rel || rel.startsWith('/') || /^[A-Za-z]:\//.test(rel) || rel.split('/').includes('..')) {
      continue;
    }
    if (seen.has(rel)) continue;

    const abs = path.resolve(rootAbs, rel);
    if (!isPathInsideRoot(abs, rootAbs)) continue;

    try {
      if (!fs.existsSync(abs)) continue;
      const stat = fs.statSync(abs);
      if (!stat.isFile()) continue;
      // 防止符号链接指向仓库外部
      const realAbs = fs.realpathSync(abs);
      const realRoot = fs.realpathSync(rootAbs);
      if (!isPathInsideRoot(realAbs, realRoot)) continue;
    } catch {
      continue;
    }

    if (onlyTestFiles) {
      const isTest =
        /\.(?:test|spec)\./i.test(rel) ||
        rel.split('/').includes('__tests__') ||
        rel.startsWith('test/') ||
        rel.startsWith('tests/') ||
        rel.includes('/test/');
      if (!isTest) continue;
    }

    seen.add(rel);
    result.push(rel);
    if (result.length >= limit) break;
  }

  return result;
}

export function filterExistingDocPaths(paths = [], repoRoot, index = null) {
  if (!Array.isArray(paths)) return [];
  const mdOnly = paths.filter(
    (p) => typeof p === 'string' && p.trim().toLowerCase().endsWith('.md')
  );
  const existing = filterExistingPaths(mdOnly, repoRoot, { maxItems: 50 });
  const indexedPaths =
    index && Array.isArray(index.docs) && index.docs.length > 0
      ? new Set(index.docs.map((d) => d && d.path).filter(Boolean))
      : null;
  const out = [];
  for (const p of existing) {
    if (indexedPaths && !indexedPaths.has(p)) continue;
    out.push(p);
    if (out.length >= 10) break;
  }
  return out;
}
