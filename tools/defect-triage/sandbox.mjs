/**
 * tools/defect-triage/sandbox.mjs
 *
 * 双卡点 HITL 隔离沙箱 TDD 执行器（纯 Node 内置模块，零外部 npm 依赖）。
 *
 * 安全不变量：
 * 1. Gate 1 在创建 worktree / 执行任何 git 命令 / 调用任何 AI 生成器之前硬校验，未过直接零副作用返回；
 * 2. 所有外部命令一律 `spawn(cmd, argsArray, { shell: false })` 参数数组执行，严禁 shell 字符串拼接；
 * 3. worktree 位于主仓库外部独立临时目录；`git reset --hard` / `git clean` / 删除分支等清理动作均有主工作区防误伤守卫；
 * 4. 强制先红后绿：未修复代码上复现测试必须非零退出（硬断言失败）才允许生成修复；修复阶段禁止改测试文件；
 * 5. 真实 git 状态审计拦截保护路径、删除文件、`.skip`/`.only` 注入与超限 diff；
 * 6. 超重试熔断自动清理 worktree 与本地临时分支、落盘诊断报告并通知人工接管；
 * 7. Gate 2 默认只导出本地 patch 与 PR 草稿（不推远端、不开 PR）；仅双开关开启时推送 `fix/ai-defect-*` 分支并创建待 Review PR，永不合并。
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
import {
  verifyGate1Approval,
  assertRemotePrGate,
  isSafeSandboxBranchName,
} from './hitl-gates.mjs';
import { createGithubPullRequestViaApi } from './github-bridge.mjs';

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
 */
export async function runCommand(
  command,
  args = [],
  { cwd, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, env = process.env, maxOutputBytes = 2 * 1024 * 1024 } = {}
) {
  return new Promise((resolve) => {
    let child;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const childEnv = {
      ...env,
      CI: '1',
      GIT_TERMINAL_PROMPT: '0',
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
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform !== 'win32' && child.pid) {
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
      finish({
        code: 127,
        stdout,
        stderr: `${stderr}${stderr ? '\n' : ''}${String(err?.message || err)}`,
        timedOut,
      });
    });

    child.on('close', (code, signal) => {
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
  // 目标尚不存在时，解析最近已存在祖先目录的 realpath 后拼接剩余段（覆盖符号链接父目录）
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

/**
 * 创建主工作区之外的隔离 git worktree 分支。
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
    throw new Error(`git worktree add failed (code ${res.code}): ${summarizeOutput(res.stderr, 600)}`);
  }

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
    // 删除前再次校验 realpath 未指向主仓库（防符号链接替换 TOCTOU）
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
  const rawTokens = String(stdout || '').split('\0').filter((t) => t.length > 0);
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

/**
 * 对沙箱内真实 git 变更做安全审计（防保护目录写入、防删文件、防 .skip/.only 作弊、防超限 diff）。
 */
export async function inspectWorktreeChanges(
  worktreePath,
  runner = runCommand,
  { maxFiles = DEFAULT_MAX_CHANGED_FILES, maxBytes = DEFAULT_MAX_PATCH_BYTES } = {}
) {
  const violations = [];
  const statusRes = await runner('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd: worktreePath,
    timeoutMs: 30_000,
  });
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
      violations.push({
        path: entry.path,
        reasonCode: 'PROTECTED_PATH_MODIFIED',
      });
    }
    if (entry.status.includes('D')) {
      violations.push({ path: entry.path, reasonCode: 'FILE_DELETION_FORBIDDEN' });
    }
  }

  const changedFiles = [...changedSet];
  if (changedFiles.length > maxFiles) {
    violations.push({ path: '', reasonCode: 'TOO_MANY_FILES_CHANGED' });
  }

  const diffRes = await runner('git', ['diff', 'HEAD'], {
    cwd: worktreePath,
    timeoutMs: 30_000,
  });
  const diffText = diffRes.code === 0 ? diffRes.stdout : '';
  if (Buffer.byteLength(diffText, 'utf8') > maxBytes) {
    violations.push({ path: '', reasonCode: 'PATCH_TOO_LARGE' });
  }

  const forbiddenPattern = /(?:\b(?:it|test|describe)\.(?:skip|only)\s*\(|\b(?:xit|xtest|xdescribe)\s*\()/i;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++') && forbiddenPattern.test(line)) {
      violations.push({ path: '<tracked-diff>', reasonCode: 'FORBIDDEN_TEST_SKIP_OR_ONLY' });
      break;
    }
  }

  // untracked 新文件不在 `git diff HEAD` 中，单独读取内容扫描 skip/only 并统计体积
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
 * 将沙箱恢复至「干净 HEAD 基线 + 固定红灯测试文件」状态（带主工作区防误伤守卫）。
 */
async function restoreCleanBaselinePreservingRedTests(
  repoRoot,
  worktreePath,
  redFiles = [],
  runner = runCommand
) {
  assertOutsideMainRepo(repoRoot, worktreePath);
  await runner('git', ['reset', '--hard', 'HEAD'], { cwd: worktreePath, timeoutMs: 30_000 });
  await runner('git', ['clean', '-fd', '-e', 'node_modules'], {
    cwd: worktreePath,
    timeoutMs: 30_000,
  });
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

/**
 * 构建 PR 描述草稿（含根因卡、先红后绿证据、CI 门禁报告与变更统计）。
 */
function buildPrBody({ ticket, rootCauseCard, redProof, gateResults, diffStat }) {
  const redSummary = String(redProof?.summary || '').slice(0, 2500);
  return [
    '## AI 缺陷修复（HITL 双卡点产出）',
    '',
    '### 1. 根因卡摘要（Gate 1 已人工审批）',
    `- 工单：${ticket?.title || rootCauseCard.ticketId}`,
    `- 根因哈希：\`${rootCauseCard.rootCauseHash}\``,
    `- 风险等级：${rootCauseCard.riskLevel || 'medium'}`,
    `- 复现假设：${rootCauseCard.reproductionHypothesis || ''}`,
    `- 候选定位文件：${(rootCauseCard.candidateFiles || []).map((f) => `\`${f}\``).join(', ')}`,
    '',
    '### 2. 先红后绿 TDD 证据',
    `- 复现测试文件：${(redProof?.testFiles || []).map((f) => `\`${f}\``).join(', ')}`,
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

/**
 * 主入口：执行带双卡点 HITL 的隔离沙箱 TDD 修复。
 */
export async function runDefectSandboxFix(options = {}) {
  const {
    ticket = {},
    rootCauseCard = null,
    repoRoot = process.cwd(),
    baseRef = 'HEAD',
    baseBranch = 'main',
    maxRetries: rawMaxRetries,
    gateCommands = DEFAULT_GATE_COMMANDS,
    relatedTestCommand = null,
    testCommand = null,
    allowRemotePr = false,
    worktreeBaseDir,
    linkNodeModules = true,
    remote = 'origin',
    labels = [],
    labelActor = null,
    labelAppliedAt = null,
    runner = runCommand,
    env = process.env,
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

  const stateStore =
    options.stateStore || new StateStore({ stateDir: options.stateDir });
  const ticketId = String(ticket?.ticketId || rootCauseCard?.ticketId || '').trim();
  const maxRetries = clampRetries(rawMaxRetries);
  const commandTimeoutMs = Number(options.commandTimeoutMs) > 0 ? Number(options.commandTimeoutMs) : DEFAULT_COMMAND_TIMEOUT_MS;

  // ── Gate 1 硬卡点（零副作用拦截：在任何 git/命令/AI 调用之前） ──
  const gate1 = verifyGate1Approval({
    ticketId,
    rootCauseCard,
    labels,
    labelActor,
    labelAppliedAt,
    stateStore,
  });
  if (!gate1.approved) {
    return {
      outcome: 'blocked_gate1',
      status: 'blocked_gate1',
      ticketId,
      reasonCode: gate1.reasonCode,
      approved: false,
      autoMerged: false,
      worktreeCreated: false,
      worktreeCleaned: true,
    };
  }

  const genTests = deps.generateReproductionTests;
  const genFix = deps.generateFixPatch;
  if (typeof genTests !== 'function' || typeof genFix !== 'function') {
    return {
      outcome: 'config_error',
      status: 'config_error',
      ticketId,
      reasonCode: 'MISSING_GENERATOR_CALLBACKS',
      autoMerged: false,
      worktreeCreated: false,
    };
  }

  const runTestsFn = async ({ worktreeDir, testFiles }) => {
    if (typeof deps.runTests === 'function') {
      return deps.runTests({ worktreeDir, testFiles });
    }
    if (Array.isArray(testCommand) && testCommand.length > 0) {
      return runner(String(testCommand[0]), [...testCommand.slice(1).map(String), ...testFiles], {
        cwd: worktreeDir,
        timeoutMs: commandTimeoutMs,
      });
    }
    const vitestBin = findVitestBin(worktreeDir, repoRoot);
    if (!vitestBin) {
      return {
        code: 127,
        stdout: '',
        stderr: 'vitest binary not found in worktree or repo node_modules',
      };
    }
    return runner(process.execPath, [vitestBin, 'run', '--root', worktreeDir, ...testFiles], {
      cwd: worktreeDir,
      timeoutMs: commandTimeoutMs,
    });
  };

  stateStore.updateTicketStatus(ticketId, 'approved_for_fix');
  stateStore.saveCard(rootCauseCard);

  let worktreeInfo = null;
  let baseSha = '';
  let attemptLogs = [];
  let redFiles = null;
  let redProof = null;
  let previousFailure = '';
  let succeeded = false;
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
    baseSha = String(shaRes.stdout || '').trim() || baseRef;

    stateStore.updateTicketStatus(ticketId, 'fixing');

    for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
      // ── 阶段一：生成并验证红灯复现测试（每次仅首个未持有红灯凭证的轮次生成） ──
      if (!redFiles) {
        let testPayload = [];
        try {
          testPayload = normalizeFilesPayload(
            await genTests({
              ticket: { ...ticket, ticketId },
              rootCauseCard,
              worktreeDir: worktreeInfo.worktreePath,
              attempt,
              previousFailure,
            })
          );
        } catch (err) {
          previousFailure = `TEST_GENERATION_ERROR: ${String(err?.message || err).slice(0, 800)}`;
          attemptLogs.push({ attempt, phase: 'test_generation', ok: false, summary: previousFailure });
          continue;
        }

        const tv = validateSandboxFileWrites(testPayload, { phase: 'test' });
        if (!tv.ok) {
          previousFailure =
            'TEST_WRITE_VIOLATION: ' +
            tv.violations.map((v) => `${v.reasonCode}(${v.path})`).join('; ');
          attemptLogs.push({ attempt, phase: 'test_validation', ok: false, summary: previousFailure });
          continue;
        }

        await restoreCleanBaselinePreservingRedTests(
          repoRoot,
          worktreeInfo.worktreePath,
          [],
          runner
        );
        try {
          writeSandboxFiles(worktreeInfo.worktreePath, testPayload);
        } catch (err) {
          previousFailure = `TEST_WRITE_BLOCKED: ${String(err?.message || err)}`;
          attemptLogs.push({ attempt, phase: 'test_write', ok: false, summary: previousFailure });
          continue;
        }

        const testPaths = testPayload.map((f) => normalizeRelPath(f.path));
        const redRun = await runTestsFn({
          worktreeDir: worktreeInfo.worktreePath,
          testFiles: testPaths,
        });

        // 硬断言红灯：未修复代码上测试退出码必须非 0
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

        redFiles = testPayload.map((f) => ({
          path: normalizeRelPath(f.path),
          content: String(f.content),
        }));
        redProof = {
          exitCode: redRun.code,
          testFiles: testPaths,
          summary: summarizeOutput(`${redRun.stdout || ''}\n${redRun.stderr || ''}`, 3000),
        };
        attemptLogs.push({ attempt, phase: 'red_assert', ok: true, code: redRun.code });
      } else {
        // 恢复干净基线并保留固定红灯测试（杜绝篡改测试与脏补丁跨轮累积）
        await restoreCleanBaselinePreservingRedTests(
          repoRoot,
          worktreeInfo.worktreePath,
          redFiles,
          runner
        );
      }

      // ── 阶段二：生成最小修复补丁（禁止改测试与保护路径） ──
      let fixPayload = [];
      try {
        fixPayload = normalizeFilesPayload(
          await genFix({
            ticket: { ...ticket, ticketId },
            rootCauseCard,
            worktreeDir: worktreeInfo.worktreePath,
            attempt,
            previousFailure,
          })
        );
      } catch (err) {
        previousFailure = `FIX_GENERATION_ERROR: ${String(err?.message || err).slice(0, 800)}`;
        attemptLogs.push({ attempt, phase: 'fix_generation', ok: false, summary: previousFailure });
        continue;
      }

      const fv = validateSandboxFileWrites(fixPayload, { phase: 'fix' });
      if (!fv.ok) {
        previousFailure =
          'FIX_WRITE_VIOLATION: ' +
          fv.violations.map((v) => `${v.reasonCode}(${v.path})`).join('; ');
        attemptLogs.push({ attempt, phase: 'fix_validation', ok: false, summary: previousFailure });
        continue;
      }

      try {
        writeSandboxFiles(worktreeInfo.worktreePath, fixPayload);
      } catch (err) {
        previousFailure = `FIX_WRITE_BLOCKED: ${String(err?.message || err)}`;
        attemptLogs.push({ attempt, phase: 'fix_write', ok: false, summary: previousFailure });
        continue;
      }

      const audit = await inspectWorktreeChanges(worktreeInfo.worktreePath, runner);
      if (!audit.ok) {
        previousFailure =
          'WORKTREE_AUDIT_VIOLATION: ' +
          audit.violations.map((v) => `${v.reasonCode}(${v.path})`).join('; ');
        attemptLogs.push({ attempt, phase: 'worktree_audit', ok: false, summary: previousFailure });
        continue;
      }

      // 绿 1：固定红灯测试转绿
      const greenRun = await runTestsFn({
        worktreeDir: worktreeInfo.worktreePath,
        testFiles: redProof.testFiles,
      });
      if (greenRun.code !== 0) {
        previousFailure =
          `GREEN_REPRO_FAILED (exit=${greenRun.code}): ` +
          summarizeOutput(`${greenRun.stdout || ''}\n${greenRun.stderr || ''}`, 2500);
        attemptLogs.push({
          attempt,
          phase: 'green_repro',
          ok: false,
          code: greenRun.code,
          summary: previousFailure,
        });
        continue;
      }

      // 绿 2：关联测试（若提供显式命令优先执行，否则执行根因卡建议的既有测试文件）
      if (Array.isArray(relatedTestCommand) && relatedTestCommand.length > 0) {
        const relRun = await runner(
          String(relatedTestCommand[0]),
          relatedTestCommand.slice(1).map(String),
          { cwd: worktreeInfo.worktreePath, timeoutMs: commandTimeoutMs }
        );
        if (relRun.code !== 0) {
          previousFailure =
            `RELATED_TESTS_FAILED (exit=${relRun.code}): ` +
            summarizeOutput(`${relRun.stdout || ''}\n${relRun.stderr || ''}`, 2000);
          attemptLogs.push({
            attempt,
            phase: 'related_tests',
            ok: false,
            code: relRun.code,
            summary: previousFailure,
          });
          continue;
        }
      } else {
        const redSet = new Set(redProof.testFiles);
        const relatedExisting = (Array.isArray(rootCauseCard.suggestedTestFiles)
          ? rootCauseCard.suggestedTestFiles
          : []
        )
          .filter(
            (p) =>
              p &&
              !redSet.has(normalizeRelPath(p)) &&
              isTestFilePath(p) &&
              fs.existsSync(path.resolve(worktreeInfo.worktreePath, p))
          )
          .slice(0, 3);
        if (relatedExisting.length > 0) {
          const relRun = await runTestsFn({
            worktreeDir: worktreeInfo.worktreePath,
            testFiles: relatedExisting.map(normalizeRelPath),
          });
          if (relRun.code !== 0) {
            previousFailure =
              `RELATED_TESTS_FAILED (exit=${relRun.code}): ` +
              summarizeOutput(`${relRun.stdout || ''}\n${relRun.stderr || ''}`, 2000);
            attemptLogs.push({
              attempt,
              phase: 'related_tests',
              ok: false,
              code: relRun.code,
              summary: previousFailure,
            });
            continue;
          }
        }
      }

      // 绿 3：全量静态门禁（默认 pnpm lint + pnpm qa:all）
      const currentGateResults = [];
      let gatesOk = true;
      for (const cmdArr of gateCommands) {
        if (!Array.isArray(cmdArr) || cmdArr.length === 0) continue;
        const cmdName = cmdArr.join(' ');
        const gateRes = await runner(String(cmdArr[0]), cmdArr.slice(1).map(String), {
          cwd: worktreeInfo.worktreePath,
          timeoutMs: commandTimeoutMs,
        });
        const item = { command: cmdName, code: gateRes.code, ok: gateRes.code === 0 };
        currentGateResults.push(item);
        if (!item.ok) {
          gatesOk = false;
          previousFailure =
            `GATE_COMMAND_FAILED (${cmdName}, exit=${gateRes.code}): ` +
            summarizeOutput(`${gateRes.stdout || ''}\n${gateRes.stderr || ''}`, 2000);
          break;
        }
      }
      lastGateResults = currentGateResults;
      if (!gatesOk) {
        attemptLogs.push({
          attempt,
          phase: 'gate_commands',
          ok: false,
          summary: previousFailure,
        });
        continue;
      }

      // 全部转绿 → 在沙箱 worktree 内提交修复 commit 并导出精确 patch
      const changedPaths = audit.changedFiles.length > 0 ? audit.changedFiles : fixPayload.map((f) => normalizeRelPath(f.path));
      await runner('git', ['add', '--', ...changedPaths], {
        cwd: worktreeInfo.worktreePath,
        timeoutMs: 30_000,
      });
      const subject = sanitizeCommitSubject(`fix(ai-defect): ${rootCauseCard.title || ticket.title || ticketId}`);
      const commitRes = await runner(
        'git',
        [
          '-c',
          'user.name=kk-defect-triage[bot]',
          '-c',
          'user.email=defect-triage@users.noreply.github.com',
          'commit',
          '-m',
          subject,
        ],
        { cwd: worktreeInfo.worktreePath, timeoutMs: 30_000 }
      );
      if (commitRes.code !== 0) {
        previousFailure = `SANDBOX_COMMIT_FAILED: ${summarizeOutput(commitRes.stderr, 800)}`;
        attemptLogs.push({ attempt, phase: 'commit', ok: false, summary: previousFailure });
        continue;
      }

      const patchRes = await runner('git', ['diff', '--binary', baseSha, 'HEAD'], {
        cwd: worktreeInfo.worktreePath,
        timeoutMs: 30_000,
      });
      patchText = patchRes.stdout || '';
      const statRes = await runner('git', ['diff', '--stat', baseSha, 'HEAD'], {
        cwd: worktreeInfo.worktreePath,
        timeoutMs: 30_000,
      });
      lastDiffStat = statRes.stdout || '';
      succeeded = true;
      attemptLogs.push({ attempt, phase: 'all_green', ok: true });
      break;
    }
  } catch (err) {
    fatalError = String(err?.message || err).slice(0, 1000);
  } finally {
    // 必须先移除 worktree 目录（保留分支引用供后续推送或清理分支），绝不留运行中的 worktree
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

  const branchName = worktreeInfo?.branchName || null;
  const worktreeRemoved = worktreeInfo?.worktreePath
    ? !fs.existsSync(worktreeInfo.worktreePath)
    : true;

  const deleteLocalBranch = async () => {
    if (!branchName || !isSafeSandboxBranchName(branchName)) return false;
    await runner('git', ['branch', '-D', branchName], { cwd: repoRoot, timeoutMs: 30_000 });
    return true;
  };

  // ── 未成功（超重试熔断 / 红灯未复现 / 致命错误） ──
  if (!succeeded) {
    await deleteLocalBranch();
    const reasonCode = fatalError
      ? 'SANDBOX_FATAL_ERROR'
      : redProof
        ? 'MAX_RETRIES_EXCEEDED'
        : 'RED_PROOF_NOT_ACHIEVED';
    const report = {
      ticketId,
      outcome: 'fused',
      status: 'circuit_breaker_fused',
      reasonCode,
      rootCauseHash: rootCauseCard.rootCauseHash,
      maxRetries,
      attempts: attemptLogs,
      redProofSummary: redProof
        ? { exitCode: redProof.exitCode, testFiles: redProof.testFiles, summary: redProof.summary.slice(0, 1000) }
        : null,
      lastFailureSummary: previousFailure,
      fatalError,
      worktreeCleaned: worktreeRemoved,
      manualHandoffRequired: true,
      autoMerged: false,
      createdAt: Date.now(),
    };
    const reportPath = stateStore.saveReport(ticketId, 'circuit-breaker', report);
    stateStore.updateTicketStatus(ticketId, 'circuit_breaker_fused', {
      reasonCode,
      reportPath,
    });

    if (typeof deps.notifyHuman === 'function') {
      try {
        await deps.notifyHuman({ ticketId, reason: 'circuit_breaker_fused', reportPath, report });
      } catch {
        // 通知失败不影响熔断清理结果
      }
    }

    return {
      outcome: 'fused',
      status: 'circuit_breaker_fused',
      ticketId,
      reasonCode,
      retryAttempts: maxRetries,
      worktreeCleaned: worktreeRemoved,
      worktreeCreated: true,
      manualHandoff: true,
      reportPath,
      lastFailureSummary: previousFailure,
      autoMerged: false,
    };
  }

  // ── 已全绿：准备 Gate 2（默认仅本地 patch；双开关开启才允许远端 push + 开 PR） ──
  const patchFile = stateStore.saveTextArtifact(ticketId, 'fix', 'patch', patchText);
  const prBody = buildPrBody({
    ticket,
    rootCauseCard,
    redProof,
    gateResults: lastGateResults,
    diffStat: lastDiffStat,
  });
  const prBodyFile = stateStore.saveTextArtifact(ticketId, 'pr-body', 'md', prBody);

  const remoteGate = assertRemotePrGate({
    allowRemotePr,
    env,
    branchName,
    baseBranch,
  });

  if (!remoteGate.allowed) {
    await deleteLocalBranch();
    const report = {
      ticketId,
      outcome: 'ready_for_manual_pr',
      status: 'ready_for_manual_pr',
      reasonCode: remoteGate.reasonCode,
      branch: branchName,
      branchDeletedAfterPatchExport: true,
      rootCauseHash: rootCauseCard.rootCauseHash,
      redProof,
      gateResults: lastGateResults,
      diffStat: lastDiffStat,
      patchFile,
      prBodyFile,
      pushed: false,
      prUrl: null,
      worktreeCleaned: worktreeRemoved,
      autoMerged: false,
      createdAt: Date.now(),
    };
    const reportPath = stateStore.saveReport(ticketId, 'manual-pr-ready', report);
    stateStore.updateTicketStatus(ticketId, 'ready_for_manual_pr', {
      reportPath,
      patchFile,
      prBodyFile,
      autoMerged: false,
    });

    return {
      outcome: 'ready_for_manual_pr',
      status: 'ready_for_manual_pr',
      ticketId,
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
    };
  }

  // 双开关均通过：推送 fix 分支 + 仅创建 PR（绝不 merge）
  try {
    const safeRemote = String(remote || 'origin');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,64}$/.test(safeRemote)) {
      throw new Error(`Unsafe git remote name: ${safeRemote}`);
    }
    const pushFn =
      deps.pushBranch ||
      (async ({ branch, remote: targetRemote }) => {
        const r = await runner('git', ['push', '-u', '--', targetRemote, branch], {
          cwd: repoRoot,
          timeoutMs: commandTimeoutMs,
        });
        if (r.code !== 0) {
          throw new Error(`git push failed (exit ${r.code}): ${summarizeOutput(r.stderr, 400)}`);
        }
        return { ok: true };
      });
    await pushFn({ repoRoot, branch: branchName, remote: safeRemote, baseBranch });

    const createPrFn =
      deps.createPullRequest ||
      (async (prInfo) => {
        const repoFullName = options.ownerRepo || env.GITHUB_REPOSITORY;
        const token = options.githubToken || env.GITHUB_TOKEN || env.GH_TOKEN;
        return createGithubPullRequestViaApi({
          repoFullName,
          baseBranch: prInfo.baseBranch,
          branchName: prInfo.branch,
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
      reportContext: { redProof, gateResults: lastGateResults, rootCauseHash: rootCauseCard.rootCauseHash },
    });

    await deleteLocalBranch();
    const report = {
      ticketId,
      outcome: 'pr_created',
      status: 'awaiting_human_pr_merge',
      branch: branchName,
      prUrl: prResult?.prUrl || prResult?.url || (typeof prResult === 'string' ? prResult : null),
      prNumber: prResult?.prNumber || prResult?.number || null,
      pushed: true,
      worktreeCleaned: worktreeRemoved,
      autoMerged: false,
      gate2Note: 'PR 已创建为待 Review 状态，必须由人类在代码托管平台审核并手动合并',
      createdAt: Date.now(),
    };
    const reportPath = stateStore.saveReport(ticketId, 'pr-created', report);
    stateStore.updateTicketStatus(ticketId, 'awaiting_human_pr_merge', {
      prUrl: report.prUrl,
      reportPath,
      autoMerged: false,
    });

    return {
      outcome: 'pr_created',
      status: 'awaiting_human_pr_merge',
      ticketId,
      branch: branchName,
      prUrl: report.prUrl,
      reportPath,
      pushed: true,
      worktreeCleaned: worktreeRemoved,
      autoMerged: false,
    };
  } catch (err) {
    await deleteLocalBranch();
    const message = String(err?.message || err).slice(0, 500);
    const reportPath = stateStore.saveReport(ticketId, 'pr-create-failed', {
      ticketId,
      outcome: 'remote_pr_failed',
      message,
      worktreeCleaned: worktreeRemoved,
      autoMerged: false,
      createdAt: Date.now(),
    });
    return {
      outcome: 'remote_pr_failed',
      status: 'remote_pr_failed',
      ticketId,
      reasonCode: 'REMOTE_PR_STEP_FAILED',
      message,
      reportPath,
      worktreeCleaned: worktreeRemoved,
      autoMerged: false,
    };
  }
}
