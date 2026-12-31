/**
 * tools/defect-triage/protected-paths.mjs
 *
 * HITL 沙箱高危路径写保护、文件写入阶段约束与符号链接防逃逸检查。
 * 设计原则：宁可误拦也不放过（fail-closed），任何无法确定安全的路径一律视为危险。
 */

import fs from 'node:fs';
import path from 'node:path';

export const PROTECTED_PATH_PATTERNS = Object.freeze([
  'policy/**（OPA 鉴权策略真源与测试）',
  'migrations/** 与 scripts/**（数据库迁移及全部运维/QA/检查脚本）',
  '.github/**（GitHub Actions 工作流与自动化配置，防 AI 自改门禁）',
  'wrangler.toml / wrangler.*.toml（运行时与绑定配置）',
  'package.json / pnpm-lock.yaml / package-lock.json / pnpm-workspace.yaml（依赖与脚本入口）',
  '.env / .env.*（环境密钥配置）',
  'functions/lib/authz/generated/**（OPA 编译产物）',
  'test/setup/** 与 test/helpers/**（共享测试基础设施）',
  'vitest.config.* / eslint.config.* / vite.config.* / playwright.config.* / prettier.config.* / tsconfig*.json（测试、构建与检查门禁配置）',
]);

export const PROTECTED_BASENAMES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'package-lock.json',
  'pnpm-workspace.yaml',
  'wrangler.toml',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.ts',
  'vitest.real-api.config.js',
  'vitest.real-api.config.mjs',
  'eslint.config.js',
  'eslint.config.mjs',
  'playwright.config.ts',
  'playwright.config.js',
]);

export const PROTECTED_DIR_PREFIXES = Object.freeze([
  'policy/',
  'migrations/',
  'scripts/',
  '.github/',
  'functions/lib/authz/generated/',
  'test/setup/',
  'test/helpers/',
]);

const EXTRA_PROTECTED_BASENAMES = Object.freeze([
  '.npmrc',
  '.pnpmfile.cjs',
  'pnpmfile.cjs',
  '.gitmodules',
  '.gitattributes',
  '.gitignore',
  'agents.md',
  'claude.md',
  '.dev.vars',
]);

const EXTRA_PROTECTED_DIR_PREFIXES = Object.freeze([
  'functions/lib/authz/',
  'tools/defect-triage/',
  '.trellis/',
  '.agent/',
  '.agents/',
  '.augment/',
  '.claude/',
  '.codex/',
  '.defect-triage/',
]);

// 内部统一小写查找表，保留上方导出常量原值以兼容外部引用
const LOWER_PROTECTED_BASENAMES = new Set(
  [...PROTECTED_BASENAMES, ...EXTRA_PROTECTED_BASENAMES].map((s) => s.toLowerCase())
);
const LOWER_PROTECTED_DIR_PREFIXES = [
  ...new Set(
    [...PROTECTED_DIR_PREFIXES, ...EXTRA_PROTECTED_DIR_PREFIXES].map((s) => s.toLowerCase())
  ),
];
const LOWER_PROTECTED_EXACT_DIRS = new Set([
  'tools',
  ...LOWER_PROTECTED_DIR_PREFIXES.map((prefix) => prefix.replace(/\/+$/, '')),
]);

export const DEFAULT_MAX_CHANGED_FILES = 12;
export const DEFAULT_MAX_PATCH_BYTES = 200 * 1024;

export function normalizeRelPath(input) {
  const raw = String(input ?? '')
    .replace(/\\/g, '/')
    .trim();
  if (!raw || raw.includes('\0') || raw.includes('\n') || raw.includes('\r')) return '';
  // 先检查原始分段：任何 '..' 段直接 fail-closed，不允许 normalize 把 a/../b 洗白
  if (raw.split('/').includes('..')) return '';
  let p = raw;
  while (p.startsWith('./')) p = p.slice(2);
  const normalized = path.posix.normalize(p);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return '';
  }
  return normalized;
}

/**
 * 判断相对路径是否命中写保护或非法路径（绝对路径、`..` 穿越、`-` 参数注入段、`.git`、保护目录/文件）。
 * 全部保护规则大小写不敏感（兼容 macOS/Windows 大小写不敏感文件系统）。
 */
export function isProtectedPath(input) {
  const raw = String(input ?? '');
  if (!raw || raw.includes('\0') || raw.includes('\n') || raw.includes('\r')) return true;
  const normalized = normalizeRelPath(raw);
  if (!normalized) return true;

  const lower = normalized.toLowerCase();
  if (lower.startsWith('/') || /^[a-z]:\//.test(lower) || lower.startsWith('~')) {
    return true;
  }

  const segments = lower.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.git' || seg.startsWith('-'))) {
    return true;
  }

  if (LOWER_PROTECTED_EXACT_DIRS.has(lower)) return true;
  for (const prefix of LOWER_PROTECTED_DIR_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }

  const base = segments[segments.length - 1];
  if (LOWER_PROTECTED_BASENAMES.has(base)) return true;
  if (/^wrangler\..+\.toml$/.test(base)) return true;
  if (base === '.env' || base.startsWith('.env.') || base.startsWith('.dev.vars.')) return true;
  if (/^tsconfig(\..+)?\.json$/.test(base)) return true;
  if (/^(?:vitest|eslint|vite|playwright)(?:\.[^/]+)?\.config\.[cm]?[jt]s$/i.test(base)) {
    return true;
  }
  if (/^prettier(?:\.[^/]+)?\.config\.[a-z0-9]+$/i.test(base)) return true;

  return false;
}

/**
 * 判断是否为可独立编写的测试文件路径（仅限 *.test.* / *.spec.*，不含共享 helpers/setup 与 '-' 参数段）。
 */
export function isTestFilePath(input) {
  const p = normalizeRelPath(input);
  if (!p || isProtectedPath(p)) return false;
  if (p.startsWith('-') || p.split('/').some((seg) => !seg || seg.startsWith('-'))) return false;
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(p);
}

/**
 * 校验 AI 文件写入列表（区分 test 生成阶段与 fix 修复阶段）。
 * - test 阶段：只允许写测试文件，禁止夹带业务源码修改；
 * - fix 阶段：只允许写非测试业务源码，禁止修改测试断言作弊；
 * - 两阶段都严格拦截保护路径、非法路径与文件数/体积超限。
 */
export function validateSandboxFileWrites(
  files,
  {
    phase = 'fix',
    maxFiles = DEFAULT_MAX_CHANGED_FILES,
    maxTotalBytes = DEFAULT_MAX_PATCH_BYTES,
  } = {}
) {
  const violations = [];
  if (!Array.isArray(files)) {
    return {
      ok: false,
      violations: [{ path: '', reasonCode: 'INVALID_FILES_PAYLOAD' }],
    };
  }
  if (files.length === 0) {
    violations.push({ path: '', reasonCode: 'EMPTY_FILES_LIST' });
  }
  if (files.length > maxFiles) {
    violations.push({ path: '', reasonCode: 'TOO_MANY_FILES' });
  }

  let totalBytes = 0;
  const seen = new Set();

  for (const entry of files) {
    const rel = normalizeRelPath(entry?.path);
    const content = entry?.content;
    if (!rel || isProtectedPath(rel)) {
      violations.push({ path: String(entry?.path || ''), reasonCode: 'PROTECTED_PATH' });
      continue;
    }
    if (seen.has(rel)) {
      violations.push({ path: rel, reasonCode: 'DUPLICATE_FILE_PATH' });
    }
    seen.add(rel);

    if (typeof content !== 'string') {
      violations.push({ path: rel, reasonCode: 'NON_STRING_CONTENT' });
      continue;
    }
    totalBytes += Buffer.byteLength(content, 'utf8');

    if (phase === 'test') {
      if (!isTestFilePath(rel)) {
        violations.push({ path: rel, reasonCode: 'NON_TEST_FILE_IN_TEST_PHASE' });
      }
    } else if (phase === 'fix') {
      if (isTestFilePath(rel)) {
        violations.push({ path: rel, reasonCode: 'TEST_FILE_MODIFIED_IN_FIX_PHASE' });
      }
    }
  }

  if (totalBytes > maxTotalBytes) {
    violations.push({ path: '', reasonCode: 'PATCH_TOO_LARGE' });
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

/**
 * 解析并校验沙箱写入绝对路径：必须在 worktreeRoot 内（非根本身）且不通过符号链接逃逸。
 */
export function assertPathInsideWorktree(worktreeRoot, relPath) {
  const rootAbs = path.resolve(worktreeRoot);
  const normalized = normalizeRelPath(relPath);
  if (!normalized || isProtectedPath(normalized)) {
    throw new Error(`Unsafe relative path for sandbox write: ${relPath}`);
  }
  const targetAbs = path.resolve(rootAbs, normalized);
  if (targetAbs === rootAbs || !targetAbs.startsWith(rootAbs + path.sep)) {
    throw new Error('Path escapes worktree root');
  }

  // 逐级向上找已存在的祖先目录做 realpath 校验（拦截已有符号链接指向 worktree 外部）
  let probe = targetAbs;
  const missingSegments = [];
  while (probe !== rootAbs && !fs.existsSync(probe)) {
    missingSegments.push(path.basename(probe));
    probe = path.dirname(probe);
  }

  if (fs.existsSync(probe)) {
    const probeStat = fs.lstatSync(probe);
    if (probeStat.isSymbolicLink()) {
      throw new Error(`Symlink write blocked in sandbox: ${relPath}`);
    }
    const rootReal = fs.realpathSync(rootAbs);
    const probeReal = fs.realpathSync(probe);
    if (probeReal !== rootReal && !probeReal.startsWith(rootReal + path.sep)) {
      throw new Error(`Realpath escapes worktree root: ${relPath}`);
    }
  }

  return { absPath: targetAbs, rootAbs };
}

/**
 * 安全写入文件列表到 worktree（先全量预检路径与防逃逸，再落盘创建父目录）。
 */
export function writeSandboxFiles(worktreeRoot, files) {
  const validatedTargets = files.map((entry) => ({
    absPath: assertPathInsideWorktree(worktreeRoot, entry.path).absPath,
    content: String(entry.content),
  }));
  for (const item of validatedTargets) {
    fs.mkdirSync(path.dirname(item.absPath), { recursive: true });
    fs.writeFileSync(item.absPath, item.content, 'utf8');
  }
  return validatedTargets.map((item) => item.absPath);
}
