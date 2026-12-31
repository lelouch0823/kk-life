/**
 * tools/defect-triage/sandbox.mjs
 *
 * 双卡点 HITL 隔离沙箱 TDD 执行器（纯 Node 内置模块，零外部 npm 依赖）。
 *
 * 安全契约：
 * 1. Gate 1 在创建 worktree / 执行任何 git 命令 / 调用任何 AI 生成器之前硬校验，未过直接零副作用返回；
 *    生成器配置检查位于 Gate 1 之后，确保未审批永远优先返回 blocked_gate1；
 * 2. 所有外部命令一律 `spawn(cmd, argsArray, { shell: false })` 参数数组执行，严禁 shell 字符串拼接；
 *    默认子进程环境使用白名单（剥离 TOKEN/SECRET/KEY 与 NODE_OPTIONS），并禁用 git hooks；
 * 3. worktree 位于主仓库外部独立临时目录（worktree 仅为文件组织隔离而非 OS 沙箱）；
 *    所有变更审计与 reset 均锚定真实 `baseSha`（同时拒绝未授权 HEAD commit），门禁后 commit 前二次复审；
 * 4. 强制先红后绿：红灯必须非 0 且非 126/127/超时；修复阶段禁止改测试文件与保护路径；
 * 5. 导出的最终 patch 再次做保护路径/删除文件/空补丁断言；Gate 2 默认只导出本地 patch，永不合并 PR；
 * 6. 支持外部 AbortSignal 取消，取消或失败均通过 finally 清理 worktree 并删除本地临时分支。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { StateStore } from './state-store.mjs';
import {
  isProtectedPath,
  isTestFilePath,
  normalizeRelPath,
  validateSandboxFileWrites,
  writeSandboxFiles,
  DEFAULT_MAX_CHANGED_FILES,
  DEFAULT_MAX_PATCH_BYTES,
} from './protected-paths.mjs';
import { verifyGate1Approval, assertRemotePrGate, isSafeSandboxBranchName } from './hitl-gates.mjs';
import { createGithubPullRequestViaApi, sanitizeBotText } from './github-bridge.mjs';
import { buildSandboxChildEnv, NULL_GIT_HOOKS_DEVICE } from './sandbox-env.mjs';
import { TICKET_STATUS } from './ticket-status.mjs';

export { buildSandboxChildEnv } from './sandbox-env.mjs';

export const DEFAULT_GATE_COMMANDS = Object.freeze([
  Object.freeze(['pnpm', 'lint']),
  Object.freeze(['pnpm', 'qa:all']),
]);
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

function clampRetries(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_MAX_RETRIES;
  return Math.min(5, Math.max(1, Math.floor(n)));
}

function summarizeOutput(text, maxChars = 3000) {
  const s = String(text || '');
  if (s.length <= maxChars) return s;
  const headLen = Math.floor(maxChars / 3);
  const tailLen = Math.max(100, maxChars - headLen - 20);
  return `${s.slice(0, headLen)}\n...[已截断]...\n${s.slice(-tailLen)}`;
}

/**
 * 非零退出码也正常 resolve（测试红灯退出码非零是预期结果），命令不存在/超时均返回结构化结果。
 * env 参数会被 buildSandboxChildEnv 强制白名单过滤；正常退出后清理同进程组残留孙进程。
 */
export async function runCommand(
  command,
  args = [],
  {
    cwd,
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    env = undefined,
    maxOutputBytes = 2 * 1024 * 1024,
    signal = null,
    allowEnvKeys = [],
  } = {}
) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: 1, stdout: '', stderr: 'aborted before spawn', timedOut: false });
      return;
    }
    let child;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timer = null;

    const childEnv = buildSandboxChildEnv(env ?? process.env);
    // 仅明确声明的 allowEnvKeys（如单次 push 专用 token 键）允许在白名单后注入，杜绝 argv 泄露
    for (const key of allowEnvKeys || []) {
      if (
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(key)) &&
        key !== 'NODE_OPTIONS' &&
        env &&
        env[key] !== undefined &&
        env[key] !== null
      ) {
        childEnv[key] = String(env[key]);
      }
    }
    let onAbort = null;
    let killSettleTimer = null;
    const killGroup = () => {
      if (!child?.pid) return;
      try {
        if (process.platform !== 'win32') {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // ignore stream destroy errors
      }
    };

    try {
      child = spawn(String(command), (args || []).map(String), {
        cwd,
        shell: false,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({ code: 127, stdout: '', stderr: String(err?.message || err), timedOut: false });
      return;
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killSettleTimer) clearTimeout(killSettleTimer);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const forceKillAndSettle = (reason) => {
      killGroup();
      if (!killSettleTimer) {
        killSettleTimer = setTimeout(() => {
          finish({
            code: 1,
            stdout,
            stderr: `${stderr}${stderr ? '\n' : ''}[${reason}]`,
            timedOut,
          });
        }, 300);
      }
    };

    onAbort = () => forceKillAndSettle('aborted by signal');
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      forceKillAndSettle('timed out');
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      const buf = Buffer.from(chunk);
      if (stdoutBytes < maxOutputBytes) {
        stdout += buf.subarray(0, maxOutputBytes - stdoutBytes).toString('utf8');
        stdoutBytes += buf.byteLength;
      }
    });

    child.stderr?.on('data', (chunk) => {
      const buf = Buffer.from(chunk);
      if (stderrBytes < maxOutputBytes) {
        stderr += buf.subarray(0, maxOutputBytes - stderrBytes).toString('utf8');
        stderrBytes += buf.byteLength;
      }
    });

    child.on('error', (err) => {
      killGroup();
      finish({
        code: 127,
        stdout,
        stderr: `${stderr}${stderr ? '\n' : ''}${String(err?.message || err)}`,
        timedOut,
      });
    });

    child.on('close', (code, signal) => {
      // 主进程退出后仍可能有 detached 孙进程留在同组，主动清理防止跨步骤存活
      if (process.platform !== 'win32' && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // 进程组已不存在
        }
      }
      finish({
        code: typeof code === 'number' ? code : 1,
        stdout,
        stderr: signal ? `${stderr}${stderr ? '\n' : ''}[terminated by signal ${signal}]` : stderr,
        timedOut,
      });
    });
  });
}


function sanitizeBranchToken(ticketId) {
  const cleaned = String(ticketId || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return cleaned || 'ticket';
}

function resolveWithRealpath(p) {
  const abs = path.resolve(p);
  if (fs.existsSync(abs)) {
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const missing = [];
  let probe = abs;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return abs;
    missing.push(path.basename(probe));
    probe = parent;
  }
  let baseReal = probe;
  try {
    baseReal = fs.realpathSync(probe);
  } catch {
    // ignore
  }
  return path.resolve(baseReal, ...missing.reverse());
}

function isInsideOrEqual(target, root) {
  return target === root || target.startsWith(root + path.sep);
}

function assertOutsideMainRepo(repoRoot, targetPath) {
  const repoAbs = path.resolve(repoRoot);
  const targetAbs = path.resolve(targetPath);
  const repoReal = resolveWithRealpath(repoAbs);
  const targetReal = resolveWithRealpath(targetAbs);
  if (
    isInsideOrEqual(targetAbs, repoAbs) ||
    isInsideOrEqual(targetReal, repoReal) ||
    isInsideOrEqual(targetAbs, repoReal)
  ) {
    throw new Error(`Refused to operate inside main repository workspace: ${targetAbs}`);
  }
  return targetAbs;
}

function stripHttpRemoteCredentials(rawUrl) {
  const url = String(rawUrl || '').trim();
  const m = url.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/]+)(\/.*)?$/);
  if (m && m[2].includes('@')) {
    const hostPart = m[2].slice(m[2].lastIndexOf('@') + 1);
    return `${m[1]}${hostPart}${m[3] || ''}`;
  }
  return url;
}

async function stripWorktreeOriginCredentials(worktreePath, runner) {
  const urlRes = await runner('git', ['remote', 'get-url', 'origin'], {
    cwd: worktreePath,
    timeoutMs: 15_000,
  });
  if (urlRes.code !== 0) return;
  const rawUrl = String(urlRes.stdout || '').trim();
  if (!rawUrl) return;
  const cleanUrl = stripHttpRemoteCredentials(rawUrl);
  if (cleanUrl !== rawUrl) {
    await runner('git', ['remote', 'set-url', 'origin', cleanUrl], {
      cwd: worktreePath,
      timeoutMs: 15_000,
    });
  }
}

/**
 * 创建主工作区之外的隔离 git worktree 分支。
 * 钩子通过 runCommand 环境级 GIT_CONFIG_*（core.hooksPath=/dev/null）禁用，不改动主仓共享 config。
 */
export async function createSandboxWorktree({
  repoRoot,
  ticketId,
  baseRef = 'HEAD',
  baseDir = path.join(os.tmpdir(), 'kk-defect-triage-worktrees'),
  linkNodeModules = true,
  runner = runCommand,
}) {
  const repoAbs = path.resolve(repoRoot);
  assertOutsideMainRepo(repoAbs, baseDir);

  const ref = String(baseRef || 'HEAD').trim();
  if (!ref || ref.startsWith('-') || ref.includes('..') || !/^[a-zA-Z0-9._/-]{1,120}$/.test(ref)) {
    throw new Error(`Unsafe baseRef: ${baseRef}`);
  }

  fs.mkdirSync(baseDir, { recursive: true });
  assertOutsideMainRepo(repoAbs, baseDir);
  const worktreePath = fs.mkdtempSync(path.join(baseDir, 'wt-'));
  assertOutsideMainRepo(repoAbs, worktreePath);

  const branchName = `fix/ai-defect-${sanitizeBranchToken(ticketId)}-${crypto.randomBytes(2).toString('hex')}`;
  if (!isSafeSandboxBranchName(branchName)) {
    fs.rmSync(worktreePath, { recursive: true, force: true });
    throw new Error('Generated branch name failed policy');
  }

  const res = await runner('git', ['worktree', 'add', '-b', branchName, worktreePath, ref], {
    cwd: repoAbs,
    timeoutMs: 60_000,
  });
  if (res.code !== 0) {
    fs.rmSync(worktreePath, { recursive: true, force: true });
    await runner('git', ['worktree', 'prune'], { cwd: repoAbs, timeoutMs: 30_000 }).catch(() => {});
    throw new Error(
      `git worktree add failed (code ${res.code}): ${summarizeOutput(res.stderr, 600)}`
    );
  }

  await stripWorktreeOriginCredentials(worktreePath, runner);

  if (linkNodeModules) {
    const srcModules = path.join(repoAbs, 'node_modules');
    const dstModules = path.join(worktreePath, 'node_modules');
    try {
      if (fs.existsSync(srcModules) && !fs.existsSync(dstModules)) {
        fs.symlinkSync(srcModules, dstModules, process.platform === 'win32' ? 'junction' : 'dir');
      }
    } catch {
      // node_modules 链接失败不致命，调用方可自行安装或注入测试命令
    }
  }

  return { worktreePath, branchName, baseRef: ref };
}

/**
 * 清理沙箱 worktree（及可选的本地 fix/ai-defect-* 分支）。绝不允许清理主工作区。
 */
export async function cleanupSandboxWorktree({
  repoRoot,
  worktreePath,
  branchName = null,
  deleteBranch = false,
  runner = runCommand,
}) {
  const repoAbs = path.resolve(repoRoot);
  const wtAbs = assertOutsideMainRepo(repoAbs, worktreePath);

  await runner('git', ['worktree', 'remove', '--force', wtAbs], {
    cwd: repoAbs,
    timeoutMs: 60_000,
  });
  if (fs.existsSync(wtAbs) || fs.lstatSync(wtAbs, { throwIfNoEntry: false })?.isSymbolicLink()) {
    assertOutsideMainRepo(repoAbs, wtAbs);
    if (fs.lstatSync(wtAbs).isSymbolicLink()) {
      fs.unlinkSync(wtAbs);
    } else {
      fs.rmSync(wtAbs, { recursive: true, force: true });
    }
    await runner('git', ['worktree', 'prune'], { cwd: repoAbs, timeoutMs: 30_000 });
  }

  let branchDeleted = false;
  if (deleteBranch && isSafeSandboxBranchName(branchName)) {
    const br = await runner('git', ['branch', '-D', branchName], {
      cwd: repoAbs,
      timeoutMs: 30_000,
    });
    branchDeleted = br.code === 0;
  }

  return {
    removed: !fs.existsSync(wtAbs),
    branchDeleted,
  };
}

/**
 * 解析 `git status --porcelain=v1 -z` 输出（NUL 分隔；R/C 重命名双路径处理）。
 */
export function parsePorcelainZ(stdout) {
  const rawTokens = String(stdout || '')
    .split('\0')
    .filter((t) => t.length > 0);
  const entries = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const token = rawTokens[i];
    if (token.length < 4) continue;
    const xy = token.slice(0, 2);
    const filePath = normalizeRelPath(token.slice(3));
    let origPath = null;
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const nextToken = rawTokens[i + 1];
      if (nextToken !== undefined) {
        origPath = normalizeRelPath(nextToken);
        i += 1;
      }
    }
    entries.push({ status: xy, path: filePath, origPath });
  }
  return entries;
}

function isValidCommitSha(value) {
  return value === 'HEAD' || /^[0-9a-f]{7,40}$/i.test(String(value || ''));
}

/**
 * 对沙箱内真实 git 变更做安全审计：锚定 baseSha、拒绝未授权 HEAD commit、拦截保护路径/删除/超限 diff。
 */
export async function inspectWorktreeChanges(
  worktreePath,
  runner = runCommand,
  {
    maxFiles = DEFAULT_MAX_CHANGED_FILES,
    maxBytes = DEFAULT_MAX_PATCH_BYTES,
    baseSha = 'HEAD',
  } = {}
) {
  if (!isValidCommitSha(baseSha)) {
    return {
      ok: false,
      violations: [{ path: '', reasonCode: 'INVALID_BASE_SHA' }],
      changedFiles: [],
    };
  }

  if (baseSha !== 'HEAD') {
    const headRes = await runner('git', ['rev-parse', 'HEAD'], {
      cwd: worktreePath,
      timeoutMs: 30_000,
    });
    const currentHead =
      headRes.code === 0
        ? String(headRes.stdout || '')
            .trim()
            .toLowerCase()
        : '';
    if (!currentHead || !currentHead.startsWith(String(baseSha).toLowerCase())) {
      return {
        ok: false,
        violations: [{ path: '', reasonCode: 'UNAUTHORIZED_HEAD_COMMIT' }],
        changedFiles: [],
      };
    }
  }

  const violations = [];
  const statusRes = await runner(
    'git',
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    {
      cwd: worktreePath,
      timeoutMs: 30_000,
    }
  );
  if (statusRes.code !== 0) {
    return {
      ok: false,
      violations: [{ path: '', reasonCode: 'GIT_STATUS_FAILED' }],
      changedFiles: [],
    };
  }

  const entries = parsePorcelainZ(statusRes.stdout);
  const changedSet = new Set();

  for (const entry of entries) {
    if (!entry.path) continue;
    changedSet.add(entry.path);
    if (isProtectedPath(entry.path) || (entry.origPath && isProtectedPath(entry.origPath))) {
      violations.push({ path: entry.path, reasonCode: 'PROTECTED_PATH_MODIFIED' });
    }
    if (entry.status.includes('D')) {
      violations.push({ path: entry.path, reasonCode: 'FILE_DELETION_FORBIDDEN' });
    }
  }

  const changedFiles = [...changedSet];
  if (changedFiles.length > maxFiles) {
    violations.push({ path: '', reasonCode: 'TOO_MANY_FILES_CHANGED' });
  }

  const diffRes = await runner('git', ['diff', String(baseSha)], {
    cwd: worktreePath,
    timeoutMs: 30_000,
  });
  if (diffRes.code !== 0) {
    violations.push({ path: '', reasonCode: 'GIT_DIFF_FAILED' });
  }
  const diffText = diffRes.code === 0 ? diffRes.stdout || '' : '';

  const forbiddenPattern =
    /(?:\b(?:it|test|describe)\.(?:skip|only)\s*\(|\b(?:xit|xtest|xdescribe)\s*\()/i;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('deleted file mode ')) {
      violations.push({ path: '<tracked-diff>', reasonCode: 'FILE_DELETION_FORBIDDEN' });
    }
    if (line.startsWith('+') && !line.startsWith('+++') && forbiddenPattern.test(line)) {
      violations.push({ path: '<tracked-diff>', reasonCode: 'FORBIDDEN_TEST_SKIP_OR_ONLY' });
      break;
    }
  }

  let untrackedBytes = 0;
  for (const entry of entries) {
    if (entry.status !== '??' || !entry.path || isProtectedPath(entry.path)) continue;
    try {
      const abs = path.resolve(worktreePath, entry.path);
      if (!abs.startsWith(path.resolve(worktreePath) + path.sep)) continue;
      if (!fs.existsSync(abs) || fs.lstatSync(abs).isSymbolicLink()) continue;
      const content = fs.readFileSync(abs, 'utf8');
      untrackedBytes += Buffer.byteLength(content, 'utf8');
      if (forbiddenPattern.test(content)) {
        violations.push({ path: entry.path, reasonCode: 'FORBIDDEN_TEST_SKIP_OR_ONLY' });
      }
    } catch {
      // 读取失败忽略，后续测试运行会自然暴露
    }
  }
  if (Buffer.byteLength(diffText, 'utf8') + untrackedBytes > maxBytes) {
    violations.push({ path: '', reasonCode: 'PATCH_TOO_LARGE' });
  }

  return {
    ok: violations.length === 0,
    violations,
    changedFiles,
  };
}

/**
 * 将沙箱恢复至「指定 baseSha 干净基线 + 固定红灯测试文件」状态。
 */
export async function restoreCleanBaselinePreservingRedTests(
  repoRoot,
  worktreePath,
  redFiles = [],
  runner = runCommand,
  baseSha = 'HEAD'
) {
  assertOutsideMainRepo(repoRoot, worktreePath);
  if (!isValidCommitSha(baseSha)) {
    throw new Error(`Unsafe baseSha for reset: ${String(baseSha)}`);
  }
  const resetRes = await runner('git', ['reset', '--hard', String(baseSha)], {
    cwd: worktreePath,
    timeoutMs: 30_000,
  });
  if (resetRes.code !== 0) {
    throw new Error(`git reset --hard baseSha failed (code ${resetRes.code})`);
  }
  const cleanRes = await runner('git', ['clean', '-fd', '-e', 'node_modules'], {
    cwd: worktreePath,
    timeoutMs: 30_000,
  });
  if (cleanRes.code !== 0) {
    throw new Error(`git clean failed (code ${cleanRes.code})`);
  }
  if (Array.isArray(redFiles) && redFiles.length > 0) {
    writeSandboxFiles(worktreePath, redFiles);
  }
}

function normalizeFilesPayload(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.files)) return raw.files;
  return [];
}

function findVitestBin(worktreePath, repoRoot) {
  const inWorktree = path.resolve(worktreePath, 'node_modules/vitest/vitest.mjs');
  if (fs.existsSync(inWorktree)) return inWorktree;
  const inRepo = path.resolve(repoRoot, 'node_modules/vitest/vitest.mjs');
  if (fs.existsSync(inRepo)) return inRepo;
  return null;
}

function sanitizeCommitSubject(text) {
  return (
    String(text || 'AI defect fix')
      .replace(/[\r\n]+/g, ' ')
      .replace(/[^\S ]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100) || 'AI defect fix'
  );
}

function snapshotWorktreeFiles(worktreePath, relPaths) {
  const map = new Map();
  for (const rel of relPaths || []) {
    try {
      const abs = path.resolve(worktreePath, rel);
      if (!abs.startsWith(path.resolve(worktreePath) + path.sep)) {
        map.set(rel, 'OUTSIDE');
        continue;
      }
      if (!fs.existsSync(abs)) {
        map.set(rel, 'MISSING');
      } else if (fs.lstatSync(abs).isSymbolicLink()) {
        map.set(rel, 'SYMLINK');
      } else {
        map.set(rel, crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex'));
      }
    } catch {
      map.set(rel, 'UNREADABLE');
    }
  }
  return map;
}

function snapshotsEqual(before, after) {
  if (before.size !== after.size) return false;
  for (const [k, v] of before) {
    if (after.get(k) !== v) return false;
  }
  return true;
}

function unescapeGitQuotedPath(raw, startIndex) {
  const bytes = [];
  let i = startIndex + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') return { value: Buffer.from(bytes).toString('utf8'), end: i + 1 };
    if (ch !== '\\') {
      const encoded = Buffer.from(ch, 'utf8');
      for (const b of encoded) bytes.push(b);
      i += 1;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) return null;
    if (next === '"' || next === '\\') {
      bytes.push(next.charCodeAt(0));
      i += 2;
    } else if (next === 't') {
      bytes.push(0x09);
      i += 2;
    } else if (next === 'n') {
      bytes.push(0x0a);
      i += 2;
    } else if (next === 'r') {
      bytes.push(0x0d);
      i += 2;
    } else if (/[0-7]/.test(next)) {
      let oct = '';
      let j = i + 1;
      while (j < raw.length && oct.length < 3 && /[0-7]/.test(raw[j])) {
        oct += raw[j];
        j += 1;
      }
      const byteVal = parseInt(oct, 8);
      if (byteVal > 255) return null;
      bytes.push(byteVal);
      i = j;
    } else {
      return null;
    }
  }
  return null;
}

function stripGitPrefix(token, prefix) {
  return token.startsWith(prefix) && token.length > prefix.length
    ? token.slice(prefix.length)
    : null;
}

export function parseDiffHeaderPaths(line) {
  if (!line.startsWith('diff --git ')) return null;
  const body = line.slice('diff --git '.length);
  if (!body) return null;
  if (body.startsWith('"')) {
    const first = unescapeGitQuotedPath(body, 0);
    if (!first || body[first.end] !== ' ') return null;
    const pos = first.end + 1;
    if (body[pos] !== '"') return null;
    const second = unescapeGitQuotedPath(body, pos);
    if (!second || second.end !== body.length) return null;
    const oldPath = stripGitPrefix(first.value, 'a/');
    const newPath = stripGitPrefix(second.value, 'b/');
    if (!oldPath || !newPath) return null;
    return { oldPath, newPath };
  }
  const splitIdx = body.lastIndexOf(' b/');
  if (splitIdx < 2) return null;
  const rawA = body.slice(0, splitIdx);
  const rawB = body.slice(splitIdx + 1);
  if (rawA.includes('"') || rawB.includes('"') || !rawB.startsWith('b/')) return null;
  const oldPath = stripGitPrefix(rawA, 'a/');
  const newPath = stripGitPrefix(rawB, 'b/');
  if (!oldPath || !newPath) return null;
  return { oldPath, newPath };
}

function parsePatchFileHeaderPath(line, markerPrefix) {
  const rest = line.slice(markerPrefix.length);
  if (!rest) return null;
  if (rest.startsWith('"')) {
    const parsed = unescapeGitQuotedPath(rest, 0);
    if (!parsed) return null;
    const trailing = rest.slice(parsed.end);
    if (trailing && !trailing.startsWith('\t')) return null;
    return parsed.value;
  }
  const tabIdx = rest.indexOf('\t');
  return tabIdx >= 0 ? rest.slice(0, tabIdx) : rest;
}

const ALLOWED_PATCH_MODE_LINE = /^(?:new file mode|old mode|new mode|mode)\s+(?:100644|100755)\s*$/;
const ANY_PATCH_MODE_LINE = /^(?:new file mode|old mode|new mode|mode)(?:\s|$)/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function validateExportedPatch(patchText, allowedPaths) {
  if (!String(patchText || '').trim()) {
    return { ok: false, reasonCode: 'EMPTY_PATCH_EXPORTED' };
  }
  const lines = String(patchText).replace(/\r\n/g, '\n').split('\n');
  let sawDiffHeader = false;
  const parsedFiles = new Set();
  // 状态机：outside（块外）| header（diff --git 头区）| hunk（@@ 正文区）| post_hunk（hunk 结束，可接下一 @@ 或新 diff --git）
  let state = 'outside';
  let currentBlock = null;
  let oldRem = 0;
  let newRem = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const isTrailingEmpty = idx === lines.length - 1 && line === '';

    if (state === 'hunk') {
      if (line === '\\ No newline at end of file') {
        continue;
      }
      if (oldRem > 0 || newRem > 0) {
        if (line.startsWith(' ')) {
          if (oldRem <= 0 || newRem <= 0) {
            return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HUNK' };
          }
          oldRem -= 1;
          newRem -= 1;
        } else if (line.startsWith('-')) {
          if (oldRem <= 0) return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HUNK' };
          oldRem -= 1;
        } else if (line.startsWith('+')) {
          if (newRem <= 0) return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HUNK' };
          newRem -= 1;
        } else if (line === '' && oldRem > 0 && newRem > 0 && !isTrailingEmpty) {
          oldRem -= 1;
          newRem -= 1;
        } else {
          return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HUNK' };
        }
        if (oldRem === 0 && newRem === 0) {
          state = 'post_hunk';
        }
        continue;
      }
      state = 'post_hunk';
    }

    if (isTrailingEmpty) continue;

    if (line.startsWith('diff --git ')) {
      sawDiffHeader = true;
      const paths = parseDiffHeaderPaths(line);
      // 任何无法解析的 diff 头一律 fail-closed，绝不跳过
      if (!paths) return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HEADER' };
      const normOld = normalizeRelPath(paths.oldPath);
      const normNew = normalizeRelPath(paths.newPath);
      if (!normOld || !normNew) return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HEADER' };
      for (const p of [paths.oldPath, paths.newPath]) {
        if (isProtectedPath(p)) return { ok: false, reasonCode: `PATCH_PROTECTED_PATH(${p})` };
        if (
          allowedPaths &&
          !allowedPaths.has(p) &&
          !allowedPaths.has(normalizeRelPath(p))
        ) {
          return { ok: false, reasonCode: `PATCH_UNAPPROVED_FILE(${p})` };
        }
      }
      parsedFiles.add(normOld);
      parsedFiles.add(normNew);
      currentBlock = {
        oldPath: normOld,
        newPath: normNew,
        sawMinus: false,
        sawPlus: false,
      };
      state = 'header';
      continue;
    }

    if (state === 'post_hunk') {
      if (line === '\\ No newline at end of file' || line === '') continue;
      if (line.startsWith('@@ ')) {
        const m = line.match(HUNK_HEADER_RE);
        if (!m) return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HUNK' };
        oldRem = m[2] !== undefined ? Number(m[2]) : m[1] === '0' ? 0 : 1;
        newRem = m[4] !== undefined ? Number(m[4]) : m[3] === '0' ? 0 : 1;
        state = oldRem > 0 || newRem > 0 ? 'hunk' : 'post_hunk';
        continue;
      }
      if (line.startsWith('--- ') || line.startsWith('+++ ')) {
        return { ok: false, reasonCode: 'PATCH_MISSING_DIFF_GIT_HEADER' };
      }
      return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HEADER' };
    }

    if (state === 'outside') {
      if (line === '') continue;
      if (line.startsWith('--- ') || line.startsWith('+++ ')) {
        return { ok: false, reasonCode: 'PATCH_MISSING_DIFF_GIT_HEADER' };
      }
      if (line.startsWith('deleted file mode ')) {
        return { ok: false, reasonCode: 'PATCH_DELETION_FORBIDDEN' };
      }
      if (ANY_PATCH_MODE_LINE.test(line)) {
        return { ok: false, reasonCode: 'PATCH_FORBIDDEN_FILE_MODE' };
      }
      return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HEADER' };
    }

    // state === 'header'（已打开 diff --git 块，尚未进入 @@ hunk 正文）
    if (line === '') continue;
    if (line.startsWith('deleted file mode ')) {
      return { ok: false, reasonCode: 'PATCH_DELETION_FORBIDDEN' };
    }
    if (
      line.startsWith('rename from ') ||
      line.startsWith('rename to ') ||
      line.startsWith('copy from ') ||
      line.startsWith('copy to ')
    ) {
      return { ok: false, reasonCode: 'PATCH_RENAME_OR_COPY_FORBIDDEN' };
    }
    if (line === 'GIT binary patch' || line.startsWith('GIT binary patch ') || line.startsWith('Binary files ')) {
      return { ok: false, reasonCode: 'PATCH_BINARY_FORBIDDEN' };
    }
    if (line.includes('Subproject commit')) {
      return { ok: false, reasonCode: 'PATCH_LINK_OR_SUBMODULE_FORBIDDEN' };
    }
    if (ANY_PATCH_MODE_LINE.test(line)) {
      if (!ALLOWED_PATCH_MODE_LINE.test(line)) {
        return { ok: false, reasonCode: 'PATCH_FORBIDDEN_FILE_MODE' };
      }
      continue;
    }
    if (line.startsWith('index ')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 3 && !/^(?:100644|100755)$/.test(parts[2])) {
        return { ok: false, reasonCode: 'PATCH_FORBIDDEN_FILE_MODE' };
      }
      continue;
    }
    if (line.startsWith('--- ')) {
      if (!currentBlock) return { ok: false, reasonCode: 'PATCH_MISSING_DIFF_GIT_HEADER' };
      const rawPath = parsePatchFileHeaderPath(line, '--- ');
      if (!rawPath) return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HEADER' };
      if (rawPath !== '/dev/null') {
        const stripped = stripGitPrefix(rawPath, 'a/');
        if (!stripped) return { ok: false, reasonCode: 'PATCH_HEADER_PATH_MISMATCH' };
        if (isProtectedPath(stripped)) {
          return { ok: false, reasonCode: `PATCH_PROTECTED_PATH(${stripped})` };
        }
        if (normalizeRelPath(stripped) !== currentBlock.oldPath) {
          return { ok: false, reasonCode: 'PATCH_HEADER_PATH_MISMATCH' };
        }
      }
      currentBlock.sawMinus = true;
      continue;
    }
    if (line.startsWith('+++ ')) {
      if (!currentBlock) return { ok: false, reasonCode: 'PATCH_MISSING_DIFF_GIT_HEADER' };
      const rawPath = parsePatchFileHeaderPath(line, '+++ ');
      if (!rawPath) return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HEADER' };
      if (rawPath === '/dev/null') {
        return { ok: false, reasonCode: 'PATCH_DELETION_FORBIDDEN' };
      }
      const stripped = stripGitPrefix(rawPath, 'b/');
      if (!stripped) return { ok: false, reasonCode: 'PATCH_HEADER_PATH_MISMATCH' };
      if (isProtectedPath(stripped)) {
        return { ok: false, reasonCode: `PATCH_PROTECTED_PATH(${stripped})` };
      }
      if (normalizeRelPath(stripped) !== currentBlock.newPath) {
        return { ok: false, reasonCode: 'PATCH_HEADER_PATH_MISMATCH' };
      }
      currentBlock.sawPlus = true;
      continue;
    }
    if (line.startsWith('@@ ')) {
      const m = line.match(HUNK_HEADER_RE);
      if (!m) return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HUNK' };
      oldRem = m[2] !== undefined ? Number(m[2]) : m[1] === '0' ? 0 : 1;
      newRem = m[4] !== undefined ? Number(m[4]) : m[3] === '0' ? 0 : 1;
      state = oldRem > 0 || newRem > 0 ? 'hunk' : 'post_hunk';
      continue;
    }
    // 未知头指令 fail-closed
    return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HEADER' };
  }

  if (!sawDiffHeader) return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HEADER' };
  if (state === 'hunk' && (oldRem > 0 || newRem > 0)) {
    return { ok: false, reasonCode: 'UNPARSEABLE_DIFF_HUNK' };
  }
  return { ok: true, files: [...parsedFiles] };
}

function buildPrBody({ ticket, rootCauseCard, redProof, gateResults, diffStat }) {
  const redSummary = String(redProof?.summary || '').slice(0, 2500);
  return [
    '## AI 缺陷修复（HITL 双卡点产出）',
    '',
    '### 1. 根因卡摘要（Gate 1 已人工审批）',
    `- 工单：${sanitizeBotText(ticket?.title || rootCauseCard.ticketId, 300)}`,
    `- 根因哈希：\`${rootCauseCard.rootCauseHash}\``,
    `- 风险等级：${rootCauseCard.riskLevel || 'medium'}`,
    `- 复现假设：${sanitizeBotText(rootCauseCard.reproductionHypothesis || '')}`,
    `- 候选定位文件：${(rootCauseCard.candidateFiles || []).map((f) => `\`${sanitizeBotText(f, 300)}\``).join(', ')}`,
    '',
    '### 2. 先红后绿 TDD 证据',
    `- 复现测试文件：${(redProof?.testFiles || []).map((f) => `\`${sanitizeBotText(f, 300)}\``).join(', ')}`,
    `- 未修复代码上的失败退出码：\`${redProof?.exitCode}\`（红灯硬断言通过）`,
    '```text',
    redSummary || '（无标准输出）',
    '```',
    `- 修复后复现测试已转绿`,
    '',
    '### 3. CI / 门禁检查报告',
    ...gateResults.map((g) => `- [${g.ok ? 'x' : ' '}] \`${g.command}\`（退出码 ${g.code}）`),
    '',
    '### 4. Diff 变更统计',
    '```text',
    diffStat || '',
    '```',
    '',
    '> **Gate 2 人工合并声明**：本 PR 由自动化沙箱仅负责创建，绝不由机器人自动合并。请研发人工 Review 并决定是否合并。',
  ].join('\n');
}

function isAbortRequested(signal) {
  return Boolean(signal?.aborted);
}

function resolveGate1OrBlock({
  ticketId,
  rootCauseCard,
  labels,
  labelActor,
  labelAppliedAt,
  stateStore,
}) {
  const gate1 = verifyGate1Approval({
    ticketId,
    rootCauseCard,
    labels,
    labelActor,
    labelAppliedAt,
    stateStore,
  });
  if (gate1.approved) return { ok: true, gate1, blockResult: null };
  return {
    ok: false,
    gate1,
    blockResult: {
      outcome: 'blocked_gate1',
      status: 'blocked_gate1',
      ticketId,
      reasonCode: gate1.reasonCode,
      approved: false,
      autoMerged: false,
      worktreeCreated: false,
      worktreeCleaned: true,
    },
  };
}

/**
 * 生成并验证红灯凭证（独立阶段）：126/127/超时视为测试环境无效立即短路，假红灯按重试预算重试。
 */
async function generateAndVerifyRedProof(
  {
    ticket,
    ticketId,
    rootCauseCard,
    worktreePath,
    repoRoot,
    genTests,
    runner,
    baseSha,
    maxRetries,
    signal,
  },
  runTestsFn
) {
  const attemptLogs = [];
  let previousFailure = '';

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    if (isAbortRequested(signal)) {
      return {
        ok: false,
        cancelled: true,
        reasonCode: 'ABORT_SIGNAL_RECEIVED',
        failureMessage: 'Cancelled',
        attemptLogs,
      };
    }

    let testPayload = [];
    try {
      testPayload = normalizeFilesPayload(
        await genTests({
          ticket: { ...ticket, ticketId },
          rootCauseCard,
          worktreeDir: worktreePath,
          attempt,
          previousFailure,
        })
      );
    } catch (err) {
      previousFailure = `TEST_GENERATION_ERROR: ${String(err?.message || err).slice(0, 800)}`;
      attemptLogs.push({ attempt, phase: 'test_generation', ok: false, summary: previousFailure });
      continue;
    }

    if (isAbortRequested(signal)) {
      return {
        ok: false,
        cancelled: true,
        reasonCode: 'ABORT_SIGNAL_RECEIVED',
        failureMessage: 'Cancelled',
        attemptLogs,
      };
    }

    const tv = validateSandboxFileWrites(testPayload, { phase: 'test' });
    if (!tv.ok) {
      previousFailure =
        'TEST_WRITE_VIOLATION: ' +
        tv.violations.map((v) => `${v.reasonCode}(${v.path})`).join('; ');
      attemptLogs.push({ attempt, phase: 'test_validation', ok: false, summary: previousFailure });
      continue;
    }

    await restoreCleanBaselinePreservingRedTests(repoRoot, worktreePath, [], runner, baseSha);
    try {
      writeSandboxFiles(worktreePath, testPayload);
    } catch (err) {
      previousFailure = `TEST_WRITE_BLOCKED: ${String(err?.message || err)}`;
      attemptLogs.push({ attempt, phase: 'test_write', ok: false, summary: previousFailure });
      continue;
    }

    const testPaths = testPayload.map((f) => normalizeRelPath(f.path));
    const redRun = await runTestsFn({ worktreeDir: worktreePath, testFiles: testPaths });

    if (isAbortRequested(signal)) {
      return {
        ok: false,
        cancelled: true,
        reasonCode: 'ABORT_SIGNAL_RECEIVED',
        failureMessage: 'Cancelled',
        attemptLogs,
      };
    }

    if (redRun.timedOut || redRun.code === 126 || redRun.code === 127) {
      previousFailure =
        `TEST_ENVIRONMENT_INVALID: 测试运行器不可用、退出码异常或超时（exit=${redRun.code}, timedOut=${Boolean(redRun.timedOut)}）。` +
        summarizeOutput(`${redRun.stdout || ''}\n${redRun.stderr || ''}`, 500);
      attemptLogs.push({
        attempt,
        phase: 'red_assert',
        ok: false,
        code: redRun.code,
        reasonCode: 'TEST_ENVIRONMENT_INVALID',
        summary: previousFailure,
      });
      return {
        ok: false,
        errorOutcome: 'config_error',
        reasonCode: 'TEST_ENVIRONMENT_INVALID',
        failureMessage: previousFailure,
        attemptLogs,
      };
    }

    if (redRun.code === 0) {
      previousFailure =
        'RED_ASSERTION_FAILED: 复现测试在未修复代码上直接通过（exit=0），未形成有效红灯复现。';
      attemptLogs.push({
        attempt,
        phase: 'red_assert',
        ok: false,
        code: redRun.code,
        summary: previousFailure,
      });
      continue;
    }

    const redFiles = testPayload.map((f) => ({
      path: normalizeRelPath(f.path),
      content: String(f.content),
    }));
    const redProof = {
      exitCode: redRun.code,
      testFiles: testPaths,
      summary: summarizeOutput(`${redRun.stdout || ''}\n${redRun.stderr || ''}`, 3000),
    };
    attemptLogs.push({ attempt, phase: 'red_assert', ok: true, code: redRun.code });
    return { ok: true, redFiles, redProof, attemptLogs, previousFailure: '' };
  }

  return {
    ok: false,
    reasonCode: 'RED_PROOF_NOT_ACHIEVED',
    failureMessage: previousFailure,
    attemptLogs,
  };
}

/**
 * 单次修复尝试：恢复基线 -> 生成/写盘 -> 一审 -> 绿灯测试/门禁 -> 门禁后二审 -> commit -> 导出 patch 终检。
 */
function attemptFail(phase, reason, failureMessage, gateResults = []) {
  return { ok: false, phase, reason, failureMessage, patchText: '', diffStat: '', gateResults };
}

function attemptCancelled(gateResults = []) {
  return {
    ok: false,
    cancelled: true,
    phase: 'cancelled',
    reason: 'ABORT_SIGNAL_RECEIVED',
    failureMessage: 'Cancelled by abort signal',
    patchText: '',
    diffStat: '',
    gateResults,
  };
}

/**
 * 绿 1 复现转绿 + 绿 2 关联测试 + 绿 3 配置门禁命令执行。
 */
async function runGreenAndGateCommands(
  {
    worktreePath,
    redProof,
    rootCauseCard,
    relatedTestCommand,
    gateCommands,
    commandTimeoutMs,
    signal,
    redTestSet,
  },
  { runner, runTestsFn }
) {
  const runCmd = (cmd, args, opts) => runner(String(cmd), (args || []).map(String), opts);
  const greenRun = await runTestsFn({
    worktreeDir: worktreePath,
    testFiles: redProof.testFiles.map(normalizeRelPath).filter(isTestFilePath),
  });
  if (isAbortRequested(signal)) return attemptCancelled();
  if (greenRun.code !== 0 || greenRun.timedOut) {
    return attemptFail(
      'green_repro',
      'GREEN_REPRO_FAILED',
      `GREEN_REPRO_FAILED (exit=${greenRun.code}): ` +
        summarizeOutput(`${greenRun.stdout || ''}\n${greenRun.stderr || ''}`, 2500)
    );
  }

  if (Array.isArray(relatedTestCommand) && relatedTestCommand.length > 0) {
    const relRun = await runCmd(
      String(relatedTestCommand[0]),
      relatedTestCommand.slice(1).map(String),
      { cwd: worktreePath, timeoutMs: commandTimeoutMs, signal }
    );
    if (relRun.code !== 0) {
      return attemptFail(
        'related_tests',
        'RELATED_TESTS_FAILED',
        `RELATED_TESTS_FAILED (exit=${relRun.code}): ` +
          summarizeOutput(`${relRun.stdout || ''}\n${relRun.stderr || ''}`, 2000)
      );
    }
  } else {
    const relatedExisting = (
      Array.isArray(rootCauseCard.suggestedTestFiles) ? rootCauseCard.suggestedTestFiles : []
    )
      .filter(
        (p) =>
          p &&
          !redTestSet.has(normalizeRelPath(p)) &&
          isTestFilePath(p) &&
          fs.existsSync(path.resolve(worktreePath, normalizeRelPath(p)))
      )
      .slice(0, 3);
    if (relatedExisting.length > 0) {
      const relRun = await runTestsFn({
        worktreeDir: worktreePath,
        testFiles: relatedExisting.map(normalizeRelPath).filter(isTestFilePath),
      });
      if (relRun.code !== 0) {
        return attemptFail(
          'related_tests',
          'RELATED_TESTS_FAILED',
          `RELATED_TESTS_FAILED (exit=${relRun.code}): ` +
            summarizeOutput(`${relRun.stdout || ''}\n${relRun.stderr || ''}`, 2000)
        );
      }
    }
  }

  const gateResults = [];
  for (const cmdArr of gateCommands) {
    if (!Array.isArray(cmdArr) || cmdArr.length === 0) continue;
    const cmdName = cmdArr.join(' ');
    const gateRes = await runCmd(String(cmdArr[0]), cmdArr.slice(1).map(String), {
      cwd: worktreePath,
      timeoutMs: commandTimeoutMs,
      signal,
    });
    const item = {
      command: cmdName,
      code: gateRes.code,
      ok: gateRes.code === 0 && !gateRes.timedOut,
    };
    gateResults.push(item);
    if (!item.ok) {
      return attemptFail(
        'gate_commands',
        'GATE_COMMAND_FAILED',
        `GATE_COMMAND_FAILED (${cmdName}, exit=${gateRes.code}): ` +
          summarizeOutput(`${gateRes.stdout || ''}\n${gateRes.stderr || ''}`, 2000),
        gateResults
      );
    }
  }
  return { ok: true, gateResults };
}

/**
 * git add / commit（检查退出码且禁用 hooks）+ 导出 patch/stat + 保护路径与删除终检。
 */
async function commitAndExportVerifiedPatch(
  { worktreePath, baseSha, changedPaths, allowedPaths, subject, gateResults },
  runner
) {
  const addRes = await runner('git', ['add', '--', ...changedPaths], {
    cwd: worktreePath,
    timeoutMs: 30_000,
  });
  if (addRes.code !== 0) {
    return attemptFail(
      'git_add',
      'GIT_ADD_FAILED',
      `GIT_ADD_FAILED: ${summarizeOutput(addRes.stderr, 800)}`,
      gateResults
    );
  }

  const commitRes = await runner(
    'git',
    [
      '-c',
      `core.hooksPath=${NULL_GIT_HOOKS_DEVICE}`,
      '-c',
      'user.name=kk-defect-triage[bot]',
      '-c',
      'user.email=defect-triage@users.noreply.github.com',
      'commit',
      '-m',
      subject,
    ],
    { cwd: worktreePath, timeoutMs: 30_000 }
  );
  if (commitRes.code !== 0) {
    return attemptFail(
      'commit',
      'SANDBOX_COMMIT_FAILED',
      `SANDBOX_COMMIT_FAILED: ${summarizeOutput(commitRes.stderr, 800)}`,
      gateResults
    );
  }

  const patchRes = await runner('git', ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--binary', baseSha, 'HEAD'], {
    cwd: worktreePath,
    timeoutMs: 30_000,
  });
  const statRes = await runner('git', ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--stat', baseSha, 'HEAD'], {
    cwd: worktreePath,
    timeoutMs: 30_000,
  });
  if (patchRes.code !== 0 || statRes.code !== 0) {
    return attemptFail(
      'patch_export',
      'GIT_DIFF_EXPORT_FAILED',
      `GIT_DIFF_EXPORT_FAILED: diff=${patchRes.code}, stat=${statRes.code}`,
      gateResults
    );
  }

  const patchText = patchRes.stdout || '';
  const pv = validateExportedPatch(patchText, allowedPaths);
  if (!pv.ok) {
    return attemptFail(
      'patch_export_audit',
      pv.reasonCode,
      `PATCH_EXPORT_AUDIT_FAILED: ${pv.reasonCode}`,
      gateResults
    );
  }

  return {
    ok: true,
    phase: 'all_green',
    reason: 'OK',
    failureMessage: '',
    patchText,
    diffStat: statRes.stdout || '',
    gateResults,
  };
}

/**
 * 单次修复尝试：恢复基线 -> 生成/写盘 -> 一审 -> 绿灯测试/门禁 -> 门禁后二审 -> commit -> 导出 patch 终检。
 */
async function runSingleFixAttempt(
  { ticket, ticketId, rootCauseCard, worktreePath, repoRoot, genFix, runner, baseSha, signal },
  {
    attempt,
    previousFailure,
    redFiles,
    redProof,
    runTestsFn,
    relatedTestCommand,
    gateCommands,
    commandTimeoutMs,
    guardMainRepoUntouched,
  }
) {
  if (isAbortRequested(signal)) return attemptCancelled();

  try {
    await restoreCleanBaselinePreservingRedTests(repoRoot, worktreePath, redFiles, runner, baseSha);
  } catch (err) {
    return attemptFail(
      'baseline_restore',
      'BASELINE_RESTORE_FAILED',
      `BASELINE_RESTORE_FAILED: ${String(err?.message || err)}`
    );
  }

  let fixPayload = [];
  try {
    fixPayload = normalizeFilesPayload(
      await genFix({
        ticket: { ...ticket, ticketId },
        rootCauseCard,
        worktreeDir: worktreePath,
        attempt,
        previousFailure,
      })
    );
  } catch (err) {
    return attemptFail(
      'fix_generation',
      'FIX_GENERATION_ERROR',
      `FIX_GENERATION_ERROR: ${String(err?.message || err).slice(0, 800)}`
    );
  }

  if (isAbortRequested(signal)) return attemptCancelled();
  const fv = validateSandboxFileWrites(fixPayload, { phase: 'fix' });
  if (!fv.ok) {
    return attemptFail(
      'fix_validation',
      'FIX_WRITE_VIOLATION',
      'FIX_WRITE_VIOLATION: ' + fv.violations.map((v) => `${v.reasonCode}(${v.path})`).join('; ')
    );
  }

  try {
    writeSandboxFiles(worktreePath, fixPayload);
  } catch (err) {
    return attemptFail(
      'fix_write',
      'FIX_WRITE_BLOCKED',
      `FIX_WRITE_BLOCKED: ${String(err?.message || err)}`
    );
  }

  const audit = await inspectWorktreeChanges(worktreePath, runner, { baseSha });
  if (!audit.ok) {
    return attemptFail(
      'worktree_audit',
      'WORKTREE_AUDIT_VIOLATION',
      'WORKTREE_AUDIT_VIOLATION: ' +
        audit.violations.map((v) => `${v.reasonCode}(${v.path})`).join('; ')
    );
  }

  const redTestSet = new Set(redProof.testFiles.map(normalizeRelPath));
  const allowedPaths = new Set([...redTestSet, ...fixPayload.map((f) => normalizeRelPath(f.path))]);
  if (audit.changedFiles.some((p) => !allowedPaths.has(p))) {
    return attemptFail(
      'worktree_audit',
      'WORKTREE_AUDIT_VIOLATION',
      'WORKTREE_AUDIT_VIOLATION: UNEXPECTED_CHANGED_FILE'
    );
  }
  const beforeSnapshot = snapshotWorktreeFiles(worktreePath, audit.changedFiles);

  const green = await runGreenAndGateCommands(
    {
      worktreePath,
      redProof,
      rootCauseCard,
      relatedTestCommand,
      gateCommands,
      commandTimeoutMs,
      signal,
      redTestSet,
    },
    { runner, runTestsFn }
  );
  if (typeof guardMainRepoUntouched === 'function') await guardMainRepoUntouched();
  if (green.cancelled) return attemptCancelled(green.gateResults);
  if (!green.ok) return green;

  if (isAbortRequested(signal)) return attemptCancelled(green.gateResults);
  const postAudit = await inspectWorktreeChanges(worktreePath, runner, { baseSha });
  const afterSnapshot = snapshotWorktreeFiles(worktreePath, postAudit.changedFiles);
  if (!postAudit.ok || !snapshotsEqual(beforeSnapshot, afterSnapshot)) {
    const detail = postAudit.violations.map((v) => `${v.reasonCode}(${v.path})`).join('; ');
    return attemptFail(
      'post_gate_audit',
      'POST_GATE_AUDIT_VIOLATION',
      `POST_GATE_AUDIT_VIOLATION: ${detail || '测试或门禁执行后文件集合/内容发生变化'}`.trim(),
      green.gateResults
    );
  }

  const changedPaths = postAudit.changedFiles.length
    ? postAudit.changedFiles
    : fixPayload.map((f) => normalizeRelPath(f.path));
  const subject = sanitizeCommitSubject(
    `fix(ai-defect): ${rootCauseCard.title || ticket.title || ticketId}`
  );
  return commitAndExportVerifiedPatch(
    { worktreePath, baseSha, changedPaths, allowedPaths, subject, gateResults: green.gateResults },
    runner
  );
}

function buildSandboxOutcomeReport(outcome, ctx) {
  const base = {
    ticketId: ctx.ticketId,
    outcome,
    rootCauseHash: ctx.rootCauseCard?.rootCauseHash || null,
    worktreeCleaned: ctx.worktreeRemoved,
    autoMerged: false,
    createdAt: Date.now(),
    childIsolation: ctx.childIsolationMode || 'env-only',
  };
  switch (outcome) {
    case 'fused':
      return {
        ...base,
        status: TICKET_STATUS.CIRCUIT_BREAKER_FUSED,
        reasonCode: ctx.reasonCode,
        maxRetries: ctx.maxRetries,
        attempts: ctx.attemptLogs,
        redProofSummary: ctx.redProof
          ? {
              exitCode: ctx.redProof.exitCode,
              testFiles: ctx.redProof.testFiles,
              summary: ctx.redProof.summary.slice(0, 1000),
            }
          : null,
        lastFailureSummary: ctx.previousFailure,
        fatalError: ctx.fatalError || null,
        manualHandoffRequired: true,
      };
    case 'config_error':
      return {
        ...base,
        status: TICKET_STATUS.CONFIG_ERROR,
        reasonCode: ctx.reasonCode,
        attempts: ctx.attemptLogs,
        lastFailureSummary: ctx.previousFailure || null,
        worktreeCreated: ctx.worktreeCreated,
      };
    case 'cancelled':
      return {
        ...base,
        status: TICKET_STATUS.CANCELLED,
        reasonCode: 'ABORT_SIGNAL_RECEIVED',
        worktreeCreated: ctx.worktreeCreated,
        attempts: ctx.attemptLogs,
      };
    case 'ready_for_manual_pr':
      return {
        ...base,
        status: TICKET_STATUS.READY_FOR_MANUAL_PR,
        reasonCode: ctx.reasonCode,
        branch: ctx.branchName,
        branchDeletedAfterPatchExport: true,
        redProof: ctx.redProof,
        gateResults: ctx.gateResults,
        diffStat: ctx.diffStat,
        patchFile: ctx.patchFile,
        prBodyFile: ctx.prBodyFile,
        pushed: false,
        prUrl: null,
      };
    case 'pr_created':
      return {
        ...base,
        status: TICKET_STATUS.AWAITING_HUMAN_PR_MERGE,
        branch: ctx.branchName,
        prUrl: ctx.prUrl || null,
        prNumber: ctx.prNumber || null,
        pushed: true,
        gate2Note: 'PR 已创建为待 Review 状态，必须由人类在代码托管平台审核并手动合并',
      };
    default:
      return {
        ...base,
        status: TICKET_STATUS.REMOTE_PR_FAILED,
        reasonCode: ctx.reasonCode || 'REMOTE_PR_STEP_FAILED',
        message: ctx.message || '',
        worktreeCreated: ctx.worktreeCreated,
      };
  }
}

export function buildDefaultPushBranch({ runner, env, commandTimeoutMs }) {
  return async ({ branch, remote: targetRemote, repoRoot: cwdRoot }) => {
    if (!isSafeSandboxBranchName(branch)) throw new Error('Unsafe branch for git push');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,64}$/.test(targetRemote)) {
      throw new Error(`Unsafe git remote name: ${targetRemote}`);
    }
    // push 前确认远端 URL 不含 userinfo 凭证
    const urlRes = await runner('git', ['remote', 'get-url', targetRemote], {
      cwd: cwdRoot,
      timeoutMs: 15_000,
    });
    if (urlRes.code === 0 && String(urlRes.stdout || '').trim()) {
      const rawUrl = String(urlRes.stdout).trim();
      const cleanUrl = stripHttpRemoteCredentials(rawUrl);
      if (cleanUrl !== rawUrl) {
        await runner('git', ['remote', 'set-url', targetRemote, cleanUrl], {
          cwd: cwdRoot,
          timeoutMs: 15_000,
        });
      }
    }

    // 仅在双开关通过且即将 push 的这一刻从显式 env 读取 token（禁止隐式回退 process.env）；
    // 经作用域限定的 credential.https://github.com.helper 仅在 get 动作输出，绝不进 argv
    const pushToken = env?.GITHUB_TOKEN || env?.GH_TOKEN || '';
    const tokenEnvKey = 'DEFECT_TRIAGE_PUSH_TOKEN';
    const gitArgs = ['-c', `core.hooksPath=${NULL_GIT_HOOKS_DEVICE}`, '-c', 'credential.helper='];
    if (pushToken) {
      gitArgs.push(
        '-c',
        'credential.https://github.com.helper=!f() { test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$DEFECT_TRIAGE_PUSH_TOKEN"; }; f'
      );
    }
    gitArgs.push('push', '-u', '--', targetRemote, branch);

    const pushEnv = {
      ...buildSandboxChildEnv(env),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: NULL_GIT_HOOKS_DEVICE,
      GIT_TERMINAL_PROMPT: '0',
    };
    if (pushToken) pushEnv[tokenEnvKey] = pushToken;
    const r = await runner('git', gitArgs, {
      cwd: cwdRoot,
      timeoutMs: commandTimeoutMs,
      env: pushEnv,
      allowEnvKeys: pushToken ? [tokenEnvKey] : [],
    });
    if (r.code !== 0) {
      let errSummary = summarizeOutput(r.stderr, 400);
      if (pushToken) errSummary = errSummary.split(pushToken).join('[redacted]');
      throw new Error(`git push failed (exit ${r.code}): ${errSummary}`);
    }
    return { ok: true };
  };
}

/**
 * 主入口：执行带双卡点 HITL 的隔离沙箱 TDD 修复。
 * options.signal 支持外部取消；取消时不导出 patch、不推远端并清理 worktree 与临时分支。
 */
export function resolveRunTestExecutor({
  deps,
  testCommand,
  repoRoot,
  runner,
  commandTimeoutMs,
  signal = null,
}) {
  const runSubprocess = (cmd, args, opts) => runner(String(cmd), (args || []).map(String), opts);
  return async ({ worktreeDir, testFiles }) => {
    const inputFiles = Array.isArray(testFiles) ? testFiles : [];
    // 所有测试文件参数必须过 isTestFilePath；任一非法即失败关闭，绝不把 '-' 参数透传给 vitest/node
    const normalizedFiles = inputFiles.map((p) => normalizeRelPath(p));
    if (
      inputFiles.length === 0 ||
      normalizedFiles.some((p) => !p || !isTestFilePath(p))
    ) {
      return {
        code: 1,
        stdout: '',
        stderr: 'INVALID_TEST_FILE_PATHS (fail-closed)',
        timedOut: false,
      };
    }
    const safeArgs = normalizedFiles.map((p) => `./${p}`);
    if (typeof deps.runTests === 'function') {
      return deps.runTests({ worktreeDir, testFiles: normalizedFiles });
    }
    if (Array.isArray(testCommand) && testCommand.length > 0) {
      return runSubprocess(
        String(testCommand[0]),
        [...testCommand.slice(1).map(String), ...safeArgs],
        { cwd: worktreeDir, timeoutMs: commandTimeoutMs, signal }
      );
    }
    const vitestBin = findVitestBin(worktreeDir, repoRoot);
    if (!vitestBin) {
      return {
        code: 127,
        stdout: '',
        stderr: 'vitest binary not found in worktree or repo node_modules',
      };
    }
    // 实测 vitest 3.2.7 中 '--' 会让位置文件过滤器失效（退化为全量跑测试）；
    // 这里用 isTestFilePath 严格过滤 + './' 前缀确保参数不以 '-' 开头且作为文件过滤器精确匹配。
    return runSubprocess(
      process.execPath,
      [vitestBin, 'run', '--root', worktreeDir, ...safeArgs],
      {
        cwd: worktreeDir,
        timeoutMs: commandTimeoutMs,
        signal,
      }
    );
  };
}

async function readMainRepoTrackedFingerprint(repoRoot, runner, stateStore = null) {
  const headRes = await runner(
    'git',
    ['-c', `core.hooksPath=${NULL_GIT_HOOKS_DEVICE}`, 'rev-parse', 'HEAD'],
    { cwd: repoRoot, timeoutMs: 20_000 }
  );
  if (headRes.code !== 0) return null;
  const st = await runner(
    'git',
    ['-c', `core.hooksPath=${NULL_GIT_HOOKS_DEVICE}`, 'status', '--porcelain=v1', '--untracked-files=all'],
    { cwd: repoRoot, timeoutMs: 20_000 }
  );
  if (st.code !== 0) return null;
  const diff = await runner(
    'git',
    ['-c', 'core.quotePath=false', '-c', `core.hooksPath=${NULL_GIT_HOOKS_DEVICE}`, 'diff', 'HEAD'],
    { cwd: repoRoot, timeoutMs: 20_000 }
  );
  if (diff.code !== 0) return null;
  const stateRel = stateStore?.stateDir
    ? normalizeRelPath(path.relative(path.resolve(repoRoot), path.resolve(stateStore.stateDir)).split(path.sep).join('/'))
    : '';
  const isExcludedPath = (rel) => {
    const clean = String(rel || '').replace(/^"|"$/g, '');
    if (clean === '.defect-triage' || clean.startsWith('.defect-triage/')) return true;
    return Boolean(stateRel && (clean === stateRel || clean.startsWith(stateRel + '/')));
  };
  const filteredStatus = String(st.stdout || '')
    .split('\n')
    .filter((line) => line && !isExcludedPath(line.slice(3)))
    .join('\n');
  const gitConfigPath = path.join(repoRoot, '.git', 'config');
  const configHash = fs.existsSync(gitConfigPath)
    ? crypto.createHash('sha256').update(fs.readFileSync(gitConfigPath)).digest('hex')
    : 'NO_CONFIG';
  const gitExcludePath = path.join(repoRoot, '.git', 'info', 'exclude');
  const excludeHash = fs.existsSync(gitExcludePath)
    ? crypto.createHash('sha256').update(fs.readFileSync(gitExcludePath)).digest('hex')
    : 'NO_EXCLUDE';
  return crypto
    .createHash('sha256')
    .update(
      String(headRes.stdout || '').trim() +
        '\n---\n' +
        filteredStatus +
        '\n---\n' +
        (diff.stdout || '') +
        '\n---\n' +
        configHash +
        '\n---\n' +
        excludeHash
    )
    .digest('hex');
}

/**
 * worktree 生命周期内的完整阶段编排：解析 baseSha -> 红灯凭证 -> 有界修复尝试 -> finally 清理 worktree。
 */
async function runSandboxWorktreeLoop(ctx, runTestsFn) {
  const {
    ticket,
    ticketId,
    rootCauseCard,
    repoRoot,
    baseRef,
    worktreeBaseDir,
    linkNodeModules,
    gateCommands,
    relatedTestCommand,
    commandTimeoutMs,
    runner,
    stateStore,
    maxRetries,
    signal,
    genTests,
    genFix,
  } = ctx;

  let worktreeInfo = null;
  let baseSha = '';
  const attemptLogs = [];
  let redProof = null;
  let previousFailure = '';
  let succeeded = false;
  let cancelled = false;
  let configFailure = null;
  let lastGateResults = [];
  let lastDiffStat = '';
  let patchText = '';
  let fatalError = null;

  try {
    worktreeInfo = await createSandboxWorktree({
      repoRoot,
      ticketId,
      baseRef,
      baseDir: worktreeBaseDir || undefined,
      linkNodeModules,
      runner,
    });
    const shaRes = await runner('git', ['rev-parse', 'HEAD'], {
      cwd: worktreeInfo.worktreePath,
      timeoutMs: 15_000,
    });
    baseSha = String(shaRes.stdout || '')
      .trim()
      .toLowerCase();
    if (shaRes.code !== 0 || !/^[0-9a-f]{40}$/.test(baseSha)) {
      throw new Error('BASE_SHA_RESOLVE_FAILED: unable to resolve full 40-hex base commit SHA');
    }
    const mainRepoFingerprint = await readMainRepoTrackedFingerprint(repoRoot, runner, stateStore);
    const guardMainRepoUntouched = async () => {
      const after = await readMainRepoTrackedFingerprint(repoRoot, runner, stateStore);
      if (mainRepoFingerprint !== null && after !== mainRepoFingerprint) {
        throw new Error('MAIN_REPO_TAMPERED_BY_SANDBOX_CHILD: main workspace tracked state changed');
      }
    };
    const guardedRunTests = async (args) => {
      try {
        return await runTestsFn(args);
      } finally {
        await guardMainRepoUntouched();
      }
    };

    stateStore.updateTicketStatus(ticketId, TICKET_STATUS.FIXING);
    const worktreePath = worktreeInfo.worktreePath;
    const redStage = await generateAndVerifyRedProof(
      {
        ticket,
        ticketId,
        rootCauseCard,
        worktreePath,
        repoRoot,
        genTests,
        runner,
        baseSha,
        maxRetries,
        signal,
      },
      guardedRunTests
    );
    attemptLogs.push(...redStage.attemptLogs);

    if (redStage.cancelled || isAbortRequested(signal)) {
      cancelled = true;
    } else if (redStage.errorOutcome === 'config_error') {
      configFailure = { reasonCode: redStage.reasonCode || 'TEST_ENVIRONMENT_INVALID' };
      previousFailure = redStage.failureMessage || '';
    } else if (!redStage.ok) {
      previousFailure = redStage.failureMessage || '';
    } else {
      redProof = redStage.redProof;
      for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
        if (isAbortRequested(signal)) {
          cancelled = true;
          break;
        }
        const result = await runSingleFixAttempt(
          {
            ticket,
            ticketId,
            rootCauseCard,
            worktreePath,
            repoRoot,
            genFix,
            runner,
            baseSha,
            signal,
          },
          {
            attempt,
            previousFailure,
            redFiles: redStage.redFiles,
            redProof,
            runTestsFn: guardedRunTests,
            relatedTestCommand,
            gateCommands,
            commandTimeoutMs,
            guardMainRepoUntouched,
          }
        );
        attemptLogs.push({
          attempt,
          phase: result.phase,
          ok: result.ok,
          summary: result.failureMessage || 'OK',
        });
        if (result.cancelled) {
          cancelled = true;
          break;
        }
        if (result.ok) {
          patchText = result.patchText;
          lastDiffStat = result.diffStat;
          lastGateResults = result.gateResults;
          succeeded = true;
          break;
        }
        previousFailure = result.failureMessage;
      }
    }
  } catch (err) {
    fatalError = String(err?.message || err).slice(0, 1000);
  } finally {
    if (worktreeInfo?.worktreePath) {
      try {
        await cleanupSandboxWorktree({
          repoRoot,
          worktreePath: worktreeInfo.worktreePath,
          branchName: worktreeInfo.branchName,
          deleteBranch: false,
          runner,
        });
      } catch (cleanupErr) {
        fatalError =
          (fatalError ? fatalError + ' | ' : '') +
          `worktree cleanup failed: ${String(cleanupErr?.message || cleanupErr)}`;
      }
    }
  }

  return {
    worktreeInfo,
    baseSha,
    childIsolation: 'env-only',
    attemptLogs,
    redProof,
    previousFailure,
    succeeded,
    cancelled,
    configFailure,
    lastGateResults,
    lastDiffStat,
    patchText,
    fatalError,
  };
}

async function removeSandboxBranch(repoRoot, branchName, runner) {
  if (!branchName || !isSafeSandboxBranchName(branchName)) return false;
  await runner('git', ['branch', '-D', branchName], { cwd: repoRoot, timeoutMs: 30_000 });
  return true;
}

function persistOutcomeReport(stateStore, kind, report, statusExtra = {}) {
  const reportPath = stateStore.saveReport(report.ticketId, kind, report);
  stateStore.updateTicketStatus(report.ticketId, report.status, { reportPath, ...statusExtra });
  return reportPath;
}

async function finalizeNonSuccessOutcome(ctx, loop) {
  const { ticketId, rootCauseCard, stateStore, repoRoot, runner, signal, maxRetries, deps } = ctx;
  const branchName = loop.worktreeInfo?.branchName || null;
  const worktreeRemoved = loop.worktreeInfo?.worktreePath
    ? !fs.existsSync(loop.worktreeInfo.worktreePath)
    : true;
  const worktreeCreated = Boolean(loop.worktreeInfo);
  await removeSandboxBranch(repoRoot, branchName, runner);

  if (loop.cancelled || isAbortRequested(signal)) {
    const report = buildSandboxOutcomeReport('cancelled', {
      ticketId,
      rootCauseCard,
      worktreeRemoved,
      worktreeCreated,
      attemptLogs: loop.attemptLogs,
    });
    const reportPath = persistOutcomeReport(stateStore, 'cancelled', report, {
      reasonCode: 'ABORT_SIGNAL_RECEIVED',
    });
    return {
      outcome: 'cancelled',
      status: TICKET_STATUS.CANCELLED,
      ticketId,
      reasonCode: 'ABORT_SIGNAL_RECEIVED',
      worktreeCleaned: worktreeRemoved,
      worktreeCreated,
      reportPath,
      autoMerged: false,
      childIsolation: loop.childIsolation || 'env-only',
    };
  }

  if (loop.configFailure) {
    const reasonCode = loop.configFailure.reasonCode;
    const report = buildSandboxOutcomeReport('config_error', {
      ticketId,
      rootCauseCard,
      worktreeRemoved,
      worktreeCreated,
      attemptLogs: loop.attemptLogs,
      reasonCode,
      previousFailure: loop.previousFailure,
    });
    const reportPath = persistOutcomeReport(stateStore, 'config-error', report, { reasonCode });
    return {
      outcome: 'config_error',
      status: TICKET_STATUS.CONFIG_ERROR,
      ticketId,
      reasonCode,
      worktreeCleaned: worktreeRemoved,
      worktreeCreated,
      reportPath,
      autoMerged: false,
      childIsolation: loop.childIsolation || 'env-only',
    };
  }

  const reasonCode = loop.fatalError
    ? 'SANDBOX_FATAL_ERROR'
    : loop.redProof
      ? 'MAX_RETRIES_EXCEEDED'
      : 'RED_PROOF_NOT_ACHIEVED';
  const report = buildSandboxOutcomeReport('fused', {
    ticketId,
    rootCauseCard,
    worktreeRemoved,
    reasonCode,
    maxRetries,
    attemptLogs: loop.attemptLogs,
    redProof: loop.redProof,
    previousFailure: loop.previousFailure,
    fatalError: loop.fatalError,
  });
  const reportPath = persistOutcomeReport(stateStore, 'circuit-breaker', report, { reasonCode });
  if (typeof deps.notifyHuman === 'function') {
    try {
      await deps.notifyHuman({ ticketId, reason: 'circuit_breaker_fused', reportPath, report });
    } catch {
      // 通知失败不影响熔断清理结果
    }
  }
  return {
    outcome: 'fused',
    status: TICKET_STATUS.CIRCUIT_BREAKER_FUSED,
    ticketId,
    reasonCode,
    retryAttempts: maxRetries,
    worktreeCleaned: worktreeRemoved,
    worktreeCreated,
    manualHandoff: true,
    reportPath,
    lastFailureSummary: loop.previousFailure,
    autoMerged: false,
    childIsolation: loop.childIsolation || 'env-only',
  };
}

async function runGate2Outcome(ctx, loop) {
  const {
    ticket,
    ticketId,
    rootCauseCard,
    stateStore,
    repoRoot,
    runner,
    allowRemotePr,
    env,
    baseBranch,
    remote,
    commandTimeoutMs,
    deps,
    options,
  } = ctx;
  const branchName = loop.worktreeInfo?.branchName || null;
  const worktreeRemoved = loop.worktreeInfo?.worktreePath
    ? !fs.existsSync(loop.worktreeInfo.worktreePath)
    : true;
  const { redProof, lastGateResults, lastDiffStat, patchText } = loop;

  const patchFile = stateStore.saveTextArtifact(ticketId, 'fix', 'patch', patchText);
  const prBody = buildPrBody({
    ticket,
    rootCauseCard,
    redProof,
    gateResults: lastGateResults,
    diffStat: lastDiffStat,
  });
  const prBodyFile = stateStore.saveTextArtifact(ticketId, 'pr-body', 'md', prBody);

  const remoteGate = assertRemotePrGate({ allowRemotePr, env, branchName, baseBranch });
  if (!remoteGate.allowed) {
    await removeSandboxBranch(repoRoot, branchName, runner);
    const report = buildSandboxOutcomeReport('ready_for_manual_pr', {
      ticketId,
      rootCauseCard,
      worktreeRemoved,
      reasonCode: remoteGate.reasonCode,
      branchName,
      redProof,
      gateResults: lastGateResults,
      diffStat: lastDiffStat,
      patchFile,
      prBodyFile,
    });
    const reportPath = persistOutcomeReport(stateStore, 'manual-pr-ready', report, {
      patchFile,
      prBodyFile,
      autoMerged: false,
    });
    return {
      outcome: 'ready_for_manual_pr',
      status: TICKET_STATUS.READY_FOR_MANUAL_PR,
      ticketId,
      rootCauseHash: rootCauseCard?.rootCauseHash || null,
      branch: branchName,
      patchFile,
      prBodyFile,
      reportPath,
      redProof,
      gateResults: lastGateResults,
      pushed: false,
      prUrl: null,
      worktreeCleaned: worktreeRemoved,
      autoMerged: false,
      childIsolation: ctx.childIsolationMode || 'env-only',
    };
  }

  try {
    const safeRemote = String(remote || 'origin');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,64}$/.test(safeRemote)) {
      throw new Error(`Unsafe git remote name: ${safeRemote}`);
    }
    const pushFn = deps.pushBranch || buildDefaultPushBranch({ runner, env, commandTimeoutMs });
    await pushFn({ repoRoot, branch: branchName, branchName, remote: safeRemote, baseBranch });

    const createPrFn =
      deps.createPullRequest ||
      (async (prInfo) => {
        const repoFullName = options.ownerRepo || env.GITHUB_REPOSITORY;
        const token = options.githubToken || env.GITHUB_TOKEN || env.GH_TOKEN;
        return createGithubPullRequestViaApi({
          repoFullName,
          baseBranch: prInfo.baseBranch,
          branchName: prInfo.branchName || prInfo.branch,
          title: prInfo.title,
          body: prInfo.body,
          token,
          fetchImpl: options.fetchImpl || fetch,
        });
      });

    const prResult = await createPrFn({
      repoRoot,
      baseBranch,
      branch: branchName,
      branchName,
      title: `fix(ai-defect): ${sanitizeCommitSubject(rootCauseCard.title || ticket.title || ticketId)}`,
      body: prBody,
      bodyFile: prBodyFile,
      patchFile,
      reportContext: {
        redProof,
        gateResults: lastGateResults,
        rootCauseHash: rootCauseCard.rootCauseHash,
      },
    });

    await removeSandboxBranch(repoRoot, branchName, runner);
    const report = buildSandboxOutcomeReport('pr_created', {
      ticketId,
      rootCauseCard,
      worktreeRemoved,
      branchName,
      prUrl: prResult?.prUrl || prResult?.url || (typeof prResult === 'string' ? prResult : null),
      prNumber: prResult?.prNumber || prResult?.number || null,
    });
    const reportPath = persistOutcomeReport(stateStore, 'pr-created', report, {
      prUrl: report.prUrl,
      autoMerged: false,
    });
    return {
      outcome: 'pr_created',
      status: TICKET_STATUS.AWAITING_HUMAN_PR_MERGE,
      ticketId,
      rootCauseHash: rootCauseCard?.rootCauseHash || null,
      branch: branchName,
      prUrl: report.prUrl,
      reportPath,
      pushed: true,
      worktreeCleaned: worktreeRemoved,
      autoMerged: false,
      childIsolation: ctx.childIsolationMode || 'env-only',
    };
  } catch (err) {
    await removeSandboxBranch(repoRoot, branchName, runner);
    let message = String(err?.message || err).slice(0, 500);
    const secretToken = options.githubToken || env?.GITHUB_TOKEN || env?.GH_TOKEN;
    if (secretToken) message = message.split(secretToken).join('[redacted]');
    const report = buildSandboxOutcomeReport('remote_pr_failed', {
      ticketId,
      rootCauseCard,
      worktreeRemoved,
      worktreeCreated: Boolean(loop.worktreeInfo),
      message,
      reasonCode: 'REMOTE_PR_STEP_FAILED',
    });
    const reportPath = persistOutcomeReport(stateStore, 'pr-create-failed', report, {
      reasonCode: 'REMOTE_PR_STEP_FAILED',
    });
    return {
      outcome: 'remote_pr_failed',
      status: TICKET_STATUS.REMOTE_PR_FAILED,
      ticketId,
      reasonCode: 'REMOTE_PR_STEP_FAILED',
      message,
      reportPath,
      worktreeCleaned: worktreeRemoved,
      autoMerged: false,
      childIsolation: ctx.childIsolationMode || 'env-only',
    };
  }
}

/**
 * 主入口：执行带双卡点 HITL 的隔离沙箱 TDD 修复（编排薄层，各阶段实现见上方辅助函数）。
 * options.signal 支持外部取消；取消时不导出 patch、不推远端并清理 worktree 与临时分支。
 */
export async function runDefectSandboxFix(options = {}) {
  const {
    ticket = {},
    rootCauseCard = null,
    repoRoot = process.cwd(),
    labels = [],
    labelActor = null,
    labelAppliedAt = null,
    signal = null,
    testCommand = null,
  } = options;
  const deps = { ...(options.deps || {}) };
  for (const key of [
    'generateReproductionTests',
    'generateFixPatch',
    'runTests',
    'pushBranch',
    'createPullRequest',
    'notifyHuman',
  ]) {
    if (typeof options[key] === 'function' && !deps[key]) deps[key] = options[key];
  }

  const stateStore = options.stateStore || new StateStore({ stateDir: options.stateDir });
  const ticketId = String(ticket?.ticketId || rootCauseCard?.ticketId || '').trim();
  const gate1 = resolveGate1OrBlock({
    ticketId,
    rootCauseCard,
    labels,
    labelActor,
    labelAppliedAt,
    stateStore,
  });
  if (!gate1.ok) return gate1.blockResult;

  // 生成器缺失检查必须在 Gate 1 通过之后
  const genTests = deps.generateReproductionTests;
  const genFix = deps.generateFixPatch;
  if (typeof genTests !== 'function' || typeof genFix !== 'function') {
    stateStore.updateTicketStatus(ticketId, TICKET_STATUS.CONFIG_ERROR, {
      reasonCode: 'MISSING_GENERATOR_CALLBACKS',
    });
    return {
      outcome: 'config_error',
      status: TICKET_STATUS.CONFIG_ERROR,
      ticketId,
      reasonCode: 'MISSING_GENERATOR_CALLBACKS',
      autoMerged: false,
      worktreeCreated: false,
      worktreeCleaned: true,
    };
  }

  const commandTimeoutMs =
    Number(options.commandTimeoutMs) > 0
      ? Number(options.commandTimeoutMs)
      : DEFAULT_COMMAND_TIMEOUT_MS;
  const runner = options.runner || runCommand;
  const env = options.env || process.env;
  const runTestsFn = resolveRunTestExecutor({
    deps,
    testCommand,
    repoRoot,
    runner,
    commandTimeoutMs,
    signal,
  });

  stateStore.updateTicketStatus(ticketId, TICKET_STATUS.APPROVED_FOR_FIX);
  stateStore.saveCard(rootCauseCard);

  const ctx = {
    options,
    deps,
    ticket,
    ticketId,
    rootCauseCard,
    repoRoot,
    stateStore,
    runner,
    env,
    signal,
    baseRef: options.baseRef || 'HEAD',
    worktreeBaseDir: options.worktreeBaseDir,
    linkNodeModules: options.linkNodeModules !== false,
    gateCommands: options.gateCommands || DEFAULT_GATE_COMMANDS,
    relatedTestCommand: options.relatedTestCommand || null,
    commandTimeoutMs,
    maxRetries: clampRetries(options.maxRetries),
    baseBranch: options.baseBranch || 'main',
    remote: options.remote || 'origin',
    allowRemotePr: options.allowRemotePr === true,
    genTests,
    genFix,
    childIsolationMode: 'env-only',
  };
  const loop = await runSandboxWorktreeLoop(ctx, runTestsFn);
  ctx.childIsolationMode = loop.childIsolation || 'env-only';
  if (!loop.succeeded || loop.cancelled || isAbortRequested(signal)) {
    return finalizeNonSuccessOutcome(ctx, loop);
  }
  return runGate2Outcome(ctx, loop);
}
