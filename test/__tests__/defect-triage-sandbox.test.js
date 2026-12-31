// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { StateStore, hashObjectSha256 } from '../../tools/defect-triage/state-store.mjs';
import {
  isProtectedPath,
  isTestFilePath,
  validateSandboxFileWrites,
  assertPathInsideWorktree,
} from '../../tools/defect-triage/protected-paths.mjs';
import {
  verifyGate1Approval,
  recordLocalApproval,
  isBotActor,
  assertRemotePrGate,
} from '../../tools/defect-triage/hitl-gates.mjs';
import {
  runDefectSandboxFix,
  createSandboxWorktree,
  cleanupSandboxWorktree,
  inspectWorktreeChanges,
  runCommand,
} from '../../tools/defect-triage/sandbox.mjs';

const tempRoots = [];

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function makeTempGitRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-sbx-test-'));
  const repoDir = path.join(root, 'repo');
  const worktreeBaseDir = path.join(root, 'worktrees');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreeBaseDir, { recursive: true });
  tempRoots.push(root);

  git(repoDir, ['init']);
  git(repoDir, ['checkout', '-B', 'main']);
  git(repoDir, ['config', 'user.name', 'Fixture User']);
  git(repoDir, ['config', 'user.email', 'fixture@example.com']);

  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'policy'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'migrations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'test', '__tests__'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.github', 'workflows'), { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'fixture-sandbox', private: true, type: 'module' }, null, 2)
  );
  fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(
    path.join(repoDir, 'src', 'calc.mjs'),
    'export function sum(a, b) { return a - b; }\n'
  );
  fs.writeFileSync(
    path.join(repoDir, 'policy', 'authz.rego'),
    'package test\ndefault allow := false\n'
  );
  fs.writeFileSync(
    path.join(repoDir, 'migrations', '0001_init.sql'),
    'CREATE TABLE demo(id INT);\n'
  );
  fs.writeFileSync(
    path.join(repoDir, '.github', 'workflows', 'ci.yml'),
    'name: ci\non: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n'
  );

  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'init fixture']);

  return { root, repoDir, worktreeBaseDir };
}

function makeBugCard(ticketId = 'bug-sandbox-1') {
  const base = {
    ticketId,
    title: 'sum 函数计算错误（相减代替相加）',
    summary: 'sum(2,3) 返回 -1 而非 5',
    candidateFiles: ['src/calc.mjs'],
    callChain: ['test/repro.test.mjs -> src/calc.mjs'],
    reproductionHypothesis: 'calc.mjs 中 return a - b 应为 return a + b',
    riskLevel: 'medium',
    riskReasons: ['核心计算函数错误'],
    suggestedTestFiles: [],
    recommendedFixScope: ['src/calc.mjs'],
    createdAt: Date.now() - 10_000,
  };
  return { ...base, rootCauseHash: hashObjectSha256(base) };
}

const RED_TEST_CONTENT = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { sum } from '../src/calc.mjs';",
  "test('sum(2,3) === 5', () => {",
  '  assert.equal(sum(2, 3), 5);',
  '});',
  '',
].join('\n');

function approvedEnv(repoDir, approvedBy = 'dev-human') {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-state-'));
  tempRoots.push(stateDir);
  const stateStore = new StateStore({ stateDir });
  const card = makeBugCard();
  stateStore.saveCard(card);
  stateStore.saveTicket({
    ticketId: card.ticketId,
    title: card.title,
    status: 'awaiting_gate1_approval',
  });
  const ap = recordLocalApproval({ stateStore, rootCauseCard: card, approvedBy });
  expect(ap.ok).toBe(true);
  return { stateStore, stateDir, card };
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('protected paths & write phase rules', () => {
  it('blocks all high-risk directories, config files, traversal and symlinks', () => {
    const mustBlock = [
      'policy/authz.rego',
      'migrations/0134_new.sql',
      'scripts/migrations/old.sql',
      '.github/workflows/defect-triage-hitl.yml',
      'wrangler.toml',
      'wrangler.preview.toml',
      'package.json',
      'pnpm-lock.yaml',
      'package-lock.json',
      'pnpm-workspace.yaml',
      '.env',
      '.env.production',
      'functions/lib/authz/generated/policy-artifact.wasm',
      'scripts/qa/check-dag-cycles.mjs',
      'vitest.config.js',
      'vitest.config.cjs',
      'vitest.config.mts',
      'vite.config.ts',
      'eslint.config.cjs',
      'playwright.config.mts',
      'scripts/check-i18n.mjs',
      'scripts/check-migration-prefixes.mjs',
      'scripts/anything-else.mjs',
      'test/setup/foo.js',
      'test/helpers/custom.js',
      'tsconfig.json',
      '../outside.js',
      '/abs/path.js',
      '.git/config',
      '',
    ];
    for (const p of mustBlock) expect(isProtectedPath(p), p).toBe(true);

    expect(isProtectedPath('src/calc.mjs')).toBe(false);
    expect(isTestFilePath('test/repro.test.mjs')).toBe(true);
    expect(isTestFilePath('src/__tests__/foo.spec.ts')).toBe(true);
    expect(isTestFilePath('test/helpers/custom.js')).toBe(false);
    expect(isTestFilePath('test/__tests__/helpers.js')).toBe(false);
    expect(
      validateSandboxFileWrites([{ path: 'test/helpers/custom.js', content: 'x' }], {
        phase: 'test',
      }).ok
    ).toBe(false);
    expect(
      validateSandboxFileWrites([{ path: 'test/setup/foo.js', content: 'x' }], { phase: 'fix' }).ok
    ).toBe(false);
    expect(
      validateSandboxFileWrites([{ path: 'test/foo.test.js', content: 'x' }], { phase: 'test' }).ok
    ).toBe(true);
    expect(
      validateSandboxFileWrites([{ path: 'src/__tests__/foo.spec.ts', content: 'x' }], {
        phase: 'test',
      }).ok
    ).toBe(true);

    const tPhase = validateSandboxFileWrites([{ path: 'src/calc.mjs', content: 'x' }], {
      phase: 'test',
    });
    expect(tPhase.ok).toBe(false);
    expect(tPhase.violations[0].reasonCode).toBe('NON_TEST_FILE_IN_TEST_PHASE');

    const fPhase = validateSandboxFileWrites([{ path: 'test/repro.test.mjs', content: 'x' }], {
      phase: 'fix',
    });
    expect(fPhase.ok).toBe(false);
    expect(fPhase.violations[0].reasonCode).toBe('TEST_FILE_MODIFIED_IN_FIX_PHASE');

    // 文件数与体积上限
    const tooBig = validateSandboxFileWrites([{ path: 'src/a.js', content: 'a'.repeat(1000) }], {
      phase: 'fix',
      maxTotalBytes: 100,
    });
    expect(tooBig.ok).toBe(false);
  });

  it('rejects symlink escape out of worktree root (assertPathInsideWorktree)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-sym-test-'));
    tempRoots.push(root);
    const inside = path.join(root, 'inside');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(inside);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(inside, 'link-out'), 'dir');

    expect(() => assertPathInsideWorktree(inside, '../escape.js')).toThrow();
    expect(() => assertPathInsideWorktree(inside, 'link-out/pwn.js')).toThrow(/Symlink|Realpath/);
  });
});

describe('HITL Gate 1 verification matrix (no side effects)', () => {
  it('blocks unapproved, bot, stale-hash, pre-card label and tampered card cases without running any command', async () => {
    const { repoDir, worktreeBaseDir } = await makeTempGitRepo();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-g1-'));
    tempRoots.push(stateDir);
    const stateStore = new StateStore({ stateDir });
    const card = makeBugCard();
    stateStore.saveCard(card);

    // 纯校验矩阵
    expect(
      verifyGate1Approval({ ticketId: card.ticketId, rootCauseCard: card, stateStore }).approved
    ).toBe(false);

    // bot 标签打标者拒绝
    const botRes = verifyGate1Approval({
      ticketId: card.ticketId,
      rootCauseCard: card,
      labels: ['hitl:approved-fix'],
      labelActor: 'github-actions[bot]',
      labelAppliedAt: card.createdAt + 1000,
      stateStore,
    });
    expect(botRes.approved).toBe(false);
    expect(botRes.reasonCode).toBe('GATE1_BOT_APPROVER_FORBIDDEN');

    // 打标签早于根因卡生成拒绝
    const early = verifyGate1Approval({
      ticketId: card.ticketId,
      rootCauseCard: card,
      labels: ['hitl:approved-fix'],
      labelActor: 'alice',
      labelAppliedAt: card.createdAt - 5000,
      stateStore,
    });
    expect(early.approved).toBe(false);
    expect(early.reasonCode).toBe('GATE1_LABEL_BEFORE_CARD');

    // 审批后修改根因卡导致哈希不匹配：篡改 hash 字段本身被完整性校验拦截
    const tamperedCard = { ...card, reproductionHypothesis: '被篡改的新根因假设' };
    const tamperRes = verifyGate1Approval({
      ticketId: card.ticketId,
      rootCauseCard: tamperedCard,
      stateStore,
    });
    expect(tamperRes.approved).toBe(false);
    expect(tamperRes.reasonCode).toBe('ROOT_CAUSE_HASH_INTEGRITY_FAILED');

    // 本地审批文件 hash 与当前卡不一致拒绝（重新生成的新卡 hash 不同但完整合法）
    const ap = recordLocalApproval({ stateStore, rootCauseCard: card, approvedBy: 'alice' });
    expect(ap.ok).toBe(true);
    const oldBase = makeBugCard(card.ticketId);
    delete oldBase.rootCauseHash;
    const newCardBase = { ...oldBase, summary: '新的根因描述', createdAt: card.createdAt + 20_000 };
    const newCard = { ...newCardBase, rootCauseHash: hashObjectSha256(newCardBase) };
    const mismatch = verifyGate1Approval({
      ticketId: card.ticketId,
      rootCauseCard: newCard,
      stateStore,
    });
    expect(mismatch.approved).toBe(false);
    expect(mismatch.reasonCode).toBe('GATE1_HASH_MISMATCH');
    expect(isBotActor('github-actions[bot]')).toBe(true);
    expect(isBotActor('zhangsan')).toBe(false);

    // 端到端 runDefectSandboxFix 在 Gate 1 未通过时零命令、零 worktree、零生成器调用
    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-g1-none-'));
    tempRoots.push(freshDir);
    const emptyStore = new StateStore({ stateDir: freshDir });
    const runnerSpy = vi.fn();
    const genTestsSpy = vi.fn();
    const genFixSpy = vi.fn();
    const res = await runDefectSandboxFix({
      ticket: { ticketId: card.ticketId, title: card.title },
      rootCauseCard: card,
      repoRoot: repoDir,
      worktreeBaseDir,
      stateStore: emptyStore,
      runner: runnerSpy,
      generateReproductionTests: genTestsSpy,
      generateFixPatch: genFixSpy,
    });
    expect(res.outcome).toBe('blocked_gate1');
    expect(res.worktreeCreated).toBe(false);
    expect(runnerSpy).not.toHaveBeenCalled();
    expect(genTestsSpy).not.toHaveBeenCalled();
    expect(genFixSpy).not.toHaveBeenCalled();
  });

  it('accepts valid GitHub label audit actor after card creation and snapshots approval', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-lbl-'));
    tempRoots.push(stateDir);
    const stateStore = new StateStore({ stateDir });
    const card = makeBugCard();
    const res = verifyGate1Approval({
      ticketId: card.ticketId,
      rootCauseCard: card,
      labels: ['bug', 'hitl:approved-fix'],
      labelActor: 'lead-dev-li',
      labelAppliedAt: new Date(card.createdAt + 60_000).toISOString(), // ISO 字符串时间同样支持
      stateStore,
    });
    expect(res.approved).toBe(true);
    expect(res.method).toBe('github_label');
    expect(stateStore.getApproval(card.ticketId).rootCauseHash).toBe(card.rootCauseHash);
  });
});

describe('real git worktree TDD sandbox in isolated temp repository', () => {
  it('runs red-green TDD in isolated worktree and exports local patch without touching main repo or pushing (default Gate 2)', async () => {
    const { repoDir, worktreeBaseDir } = await makeTempGitRepo();
    const { stateStore, card } = approvedEnv(repoDir);
    const headBefore = git(repoDir, ['rev-parse', 'HEAD']).trim();
    const pushSpy = vi.fn();
    const prSpy = vi.fn();

    const res = await runDefectSandboxFix({
      ticket: { ticketId: card.ticketId, title: card.title },
      rootCauseCard: card,
      repoRoot: repoDir,
      worktreeBaseDir,
      linkNodeModules: false,
      stateStore,
      testCommand: [process.execPath, '--test'],
      gateCommands: [[process.execPath, '-e', 'process.exit(0)']],
      generateReproductionTests: () => [{ path: 'test/repro.test.mjs', content: RED_TEST_CONTENT }],
      generateFixPatch: () => [
        { path: 'src/calc.mjs', content: 'export function sum(a, b) { return a + b; }\n' },
      ],
      pushBranch: pushSpy,
      createPullRequest: prSpy,
    });

    expect(res.outcome).toBe('ready_for_manual_pr');
    expect(res.autoMerged).toBe(false);
    expect(res.pushed).toBe(false);
    expect(res.prUrl).toBeNull();
    expect(res.worktreeCleaned).toBe(true);
    expect(res.redProof.exitCode).not.toBe(0); // 真实红灯证据：未修复代码退出码非 0
    expect(pushSpy).not.toHaveBeenCalled();
    expect(prSpy).not.toHaveBeenCalled();

    // patch 与 PR body 文件落盘且包含真实变更
    const patchContent = fs.readFileSync(res.patchFile, 'utf8');
    expect(patchContent).toContain('src/calc.mjs');
    expect(patchContent).toContain('return a + b;');
    expect(patchContent).toContain('test/repro.test.mjs');
    const prBody = fs.readFileSync(res.prBodyFile, 'utf8');
    expect(prBody).toContain(card.rootCauseHash);
    expect(prBody).toContain('Gate 2');

    // 主工作区零污染证明：主仓 calc.mjs 仍是旧代码、仍在 main、HEAD 未动、工作区无脏文件、无残留分支/worktree
    expect(fs.readFileSync(path.join(repoDir, 'src', 'calc.mjs'), 'utf8')).toContain(
      'return a - b;'
    );
    expect(git(repoDir, ['rev-parse', 'HEAD']).trim()).toBe(headBefore);
    expect(git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main');
    expect(git(repoDir, ['status', '--porcelain']).trim()).toBe('');
    expect(git(repoDir, ['branch', '--list', 'fix/ai-defect-*']).trim()).toBe('');
    expect(git(repoDir, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)).toHaveLength(1);
    expect(stateStore.getTicket(card.ticketId).status).toBe('ready_for_manual_pr');
  }, 30000);

  it('recovers from a transient gate failure on retry attempt and still cleans up', async () => {
    const { repoDir, worktreeBaseDir } = await makeTempGitRepo();
    const { stateStore, card } = approvedEnv(repoDir);

    // 写一个放在临时目录的计数门禁脚本：第一次调用退出 1，第二次退出 0
    const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-gate-flaky-'));
    tempRoots.push(gateDir);
    const counterFile = path.join(gateDir, 'count.txt');
    const gateScript = path.join(gateDir, 'flaky-gate.mjs');
    fs.writeFileSync(
      gateScript,
      `import fs from 'node:fs';\nconst f = ${JSON.stringify(counterFile)};\nconst n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) + 1 : 1;\nfs.writeFileSync(f, String(n));\nprocess.exit(n >= 2 ? 0 : 1);\n`
    );

    const fixSpy = vi.fn(() => [
      { path: 'src/calc.mjs', content: 'export function sum(a, b) { return a + b; }\n' },
    ]);
    const res = await runDefectSandboxFix(
      {
        ticket: { ticketId: card.ticketId },
        rootCauseCard: card,
        repoRoot: repoDir,
        worktreeBaseDir,
        linkNodeModules: false,
        stateStore,
        testCommand: [process.execPath, '--test'],
        gateCommands: [[process.execPath, gateScript]],
        generateReproductionTests: () => [
          { path: 'test/repro.test.mjs', content: RED_TEST_CONTENT },
        ],
        generateFixPatch: fixSpy,
      },
      30_000
    );

    expect(res.outcome).toBe('ready_for_manual_pr');
    expect(fixSpy).toHaveBeenCalledTimes(2);
    expect(res.gateResults.every((g) => g.ok)).toBe(true);
  }, 30000);

  it('rejects fake red tests that pass on unfixed code and never runs fix generator (circuit breaker)', async () => {
    const { repoDir, worktreeBaseDir } = await makeTempGitRepo();
    const { stateStore, card } = approvedEnv(repoDir);
    const fixSpy = vi.fn();
    const notifySpy = vi.fn();

    const res = await runDefectSandboxFix(
      {
        ticket: { ticketId: card.ticketId },
        rootCauseCard: card,
        repoRoot: repoDir,
        worktreeBaseDir,
        linkNodeModules: false,
        stateStore,
        maxRetries: 2,
        testCommand: [process.execPath, '--test'],
        gateCommands: [],
        generateReproductionTests: () => [
          {
            path: 'test/repro.test.mjs',
            content:
              "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('always passes', () => assert.equal(1, 1));\n",
          },
        ],
        generateFixPatch: fixSpy,
        notifyHuman: notifySpy,
      },
      30_000
    );

    expect(res.outcome).toBe('fused');
    expect(res.manualHandoff).toBe(true);
    expect(res.reasonCode).toBe('RED_PROOF_NOT_ACHIEVED');
    expect(res.worktreeCleaned).toBe(true);
    expect(fixSpy).not.toHaveBeenCalled(); // 假红灯绝不进入修复！
    expect(notifySpy).toHaveBeenCalledTimes(1);

    const report = JSON.parse(fs.readFileSync(res.reportPath, 'utf8'));
    expect(report.manualHandoffRequired).toBe(true);
    expect(report.worktreeCleaned).toBe(true);
    expect(report.attempts.some((a) => String(a.summary).includes('RED_ASSERTION_FAILED'))).toBe(
      true
    );
    expect(git(repoDir, ['branch', '--list', 'fix/ai-defect-*']).trim()).toBe('');
  }, 30000);

  it('blocks fix attempts that touch protected files or mutate test assertions and fuses with default maxRetries=3', async () => {
    const { repoDir, worktreeBaseDir } = await makeTempGitRepo();
    const { stateStore, card } = approvedEnv(repoDir);
    const fixSpy = vi.fn(() => [
      { path: 'migrations/0001_init.sql', content: 'DROP TABLE demo;\n' },
      { path: 'test/repro.test.mjs', content: 'broken assertion' },
    ]);

    const res = await runDefectSandboxFix(
      {
        ticket: { ticketId: card.ticketId },
        rootCauseCard: card,
        repoRoot: repoDir,
        worktreeBaseDir,
        linkNodeModules: false,
        stateStore,
        // 不传 maxRetries 验证默认 3 次熔断
        testCommand: [process.execPath, '--test'],
        generateReproductionTests: () => [
          { path: 'test/repro.test.mjs', content: RED_TEST_CONTENT },
        ],
        generateFixPatch: fixSpy,
      },
      30_000
    );

    expect(res.outcome).toBe('fused');
    expect(res.retryAttempts).toBe(3);
    expect(fixSpy).toHaveBeenCalledTimes(3);
    expect(String(res.lastFailureSummary)).toMatch(/FIX_WRITE_VIOLATION/);
    expect(String(res.lastFailureSummary)).toMatch(
      /PROTECTED_PATH|TEST_FILE_MODIFIED_IN_FIX_PHASE/
    );

    // 原仓库保护文件未被破坏
    expect(fs.readFileSync(path.join(repoDir, 'migrations', '0001_init.sql'), 'utf8')).toContain(
      'CREATE TABLE'
    );
    expect(git(repoDir, ['status', '--porcelain']).trim()).toBe('');
  }, 30000);

  it('fuses after bounded retries when patch never turns tests green and cleans worktree and branch', async () => {
    const { repoDir, worktreeBaseDir } = await makeTempGitRepo();
    const { stateStore, card } = approvedEnv(repoDir);
    const fixSpy = vi.fn(() => [
      { path: 'src/calc.mjs', content: 'export function sum(a, b) { return a - b; }\n' },
    ]);

    const res = await runDefectSandboxFix(
      {
        ticket: { ticketId: card.ticketId },
        rootCauseCard: card,
        repoRoot: repoDir,
        worktreeBaseDir,
        linkNodeModules: false,
        stateStore,
        maxRetries: 3,
        testCommand: [process.execPath, '--test'],
        generateReproductionTests: () => [
          { path: 'test/repro.test.mjs', content: RED_TEST_CONTENT },
        ],
        generateFixPatch: fixSpy,
      },
      30_000
    );

    expect(res.outcome).toBe('fused');
    expect(res.reasonCode).toBe('MAX_RETRIES_EXCEEDED');
    expect(fixSpy).toHaveBeenCalledTimes(3);
    expect(fs.existsSync(res.reportPath)).toBe(true);
    expect(git(repoDir, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)).toHaveLength(1);
    expect(git(repoDir, ['branch', '--list', 'fix/ai-defect-*']).trim()).toBe('');
  }, 30000);

  it('inspectWorktreeChanges detects deleted files, protected file modifications and injected .skip', async () => {
    const { repoDir, worktreeBaseDir } = await makeTempGitRepo();
    const wt = await createSandboxWorktree({
      repoRoot: repoDir,
      ticketId: 'audit-test',
      baseDir: worktreeBaseDir,
      linkNodeModules: false,
    });
    try {
      // 1. 删除受跟踪文件
      fs.rmSync(path.join(wt.worktreePath, 'src', 'calc.mjs'));
      let audit = await inspectWorktreeChanges(wt.worktreePath);
      expect(audit.ok).toBe(false);
      expect(audit.violations.some((v) => v.reasonCode === 'FILE_DELETION_FORBIDDEN')).toBe(true);

      await cleanupSandboxWorktree({
        repoRoot: repoDir,
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
        deleteBranch: true,
      });

      // 2. 修改保护文件 + 注入 .skip 新测试
      const wt2 = await createSandboxWorktree({
        repoRoot: repoDir,
        ticketId: 'audit-test-2',
        baseDir: worktreeBaseDir,
        linkNodeModules: false,
      });
      fs.writeFileSync(path.join(wt2.worktreePath, 'policy', 'authz.rego'), 'package pwn\n');
      fs.mkdirSync(path.join(wt2.worktreePath, 'test'), { recursive: true });
      fs.writeFileSync(
        path.join(wt2.worktreePath, 'test', 'sneaky.test.mjs'),
        "import test from 'node:test';\ntest.skip('skip', () => {});\n"
      );
      audit = await inspectWorktreeChanges(wt2.worktreePath);
      expect(audit.violations.some((v) => v.reasonCode === 'PROTECTED_PATH_MODIFIED')).toBe(true);
      expect(audit.violations.some((v) => v.reasonCode === 'FORBIDDEN_TEST_SKIP_OR_ONLY')).toBe(
        true
      );
      await cleanupSandboxWorktree({
        repoRoot: repoDir,
        worktreePath: wt2.worktreePath,
        branchName: wt2.branchName,
        deleteBranch: true,
      });
    } finally {
      // 清理主仓 worktree 列表元数据
      git(repoDir, ['worktree', 'prune']);
    }

    // 防误伤铁律：拒绝把主仓库路径当沙箱 worktree 清理
    await expect(
      cleanupSandboxWorktree({ repoRoot: repoDir, worktreePath: repoDir })
    ).rejects.toThrow();
  }, 30000);

  it('Gate 2 requires double opt-in for remote PR and never auto-merges', async () => {
    // 纯准入规则
    expect(
      assertRemotePrGate({
        allowRemotePr: true,
        env: { DEFECT_TRIAGE_ENABLE_REMOTE_PR: '0' },
        branchName: 'fix/ai-defect-1',
      }).allowed
    ).toBe(false);
    expect(
      assertRemotePrGate({
        allowRemotePr: true,
        env: { DEFECT_TRIAGE_ENABLE_REMOTE_PR: '1' },
        branchName: 'main',
      }).allowed
    ).toBe(false);

    // 仅 allowRemotePr=true 但无环境变量开关：不触发远端推送，退化为本地 patch
    const { repoDir, worktreeBaseDir } = await makeTempGitRepo();
    const { stateStore, card } = approvedEnv(repoDir);
    const pushSpy = vi.fn();
    const prSpy = vi.fn();

    const localRes = await runDefectSandboxFix({
      ticket: { ticketId: card.ticketId },
      rootCauseCard: card,
      repoRoot: repoDir,
      worktreeBaseDir,
      linkNodeModules: false,
      stateStore,
      testCommand: [process.execPath, '--test'],
      gateCommands: [],
      allowRemotePr: true,
      env: { ...process.env, DEFECT_TRIAGE_ENABLE_REMOTE_PR: '0' },
      generateReproductionTests: () => [{ path: 'test/repro.test.mjs', content: RED_TEST_CONTENT }],
      generateFixPatch: () => [
        { path: 'src/calc.mjs', content: 'export function sum(a, b) { return a + b; }\n' },
      ],
      pushBranch: pushSpy,
      createPullRequest: prSpy,
    });
    expect(localRes.outcome).toBe('ready_for_manual_pr');
    expect(pushSpy).not.toHaveBeenCalled();

    // 双开关均开启（注入 push/PR 回调，不触网）：仅推分支和开 PR，autoMerged=false，本地临时分支清理
    const pushSpy2 = vi.fn(async () => ({ ok: true }));
    const prSpy2 = vi.fn(async () => ({
      prUrl: 'https://github.com/org/repo/pull/42',
      prNumber: 42,
    }));
    const remoteRes = await runDefectSandboxFix(
      {
        ticket: { ticketId: card.ticketId },
        rootCauseCard: card,
        repoRoot: repoDir,
        worktreeBaseDir,
        linkNodeModules: false,
        stateStore,
        testCommand: [process.execPath, '--test'],
        gateCommands: [],
        allowRemotePr: true,
        env: { ...process.env, DEFECT_TRIAGE_ENABLE_REMOTE_PR: '1' },
        generateReproductionTests: () => [
          { path: 'test/repro.test.mjs', content: RED_TEST_CONTENT },
        ],
        generateFixPatch: () => [
          { path: 'src/calc.mjs', content: 'export function sum(a, b) { return a + b; }\n' },
        ],
        pushBranch: pushSpy2,
        createPullRequest: prSpy2,
      },
      30_000
    );

    expect(remoteRes.outcome).toBe('pr_created');
    expect(remoteRes.pushed).toBe(true);
    expect(remoteRes.autoMerged).toBe(false);
    expect(remoteRes.status).toBe('awaiting_human_pr_merge');
    expect(remoteRes.prUrl).toBe('https://github.com/org/repo/pull/42');
    expect(pushSpy2).toHaveBeenCalledTimes(1);
    expect(prSpy2).toHaveBeenCalledTimes(1);
    expect(pushSpy2.mock.calls[0][0].branch).toMatch(/^fix\/ai-defect-/);
    expect(pushSpy2.mock.calls[0][0].branchName).toBe(pushSpy2.mock.calls[0][0].branch);
    expect(prSpy2.mock.calls[0][0].branchName).toBe(pushSpy2.mock.calls[0][0].branch);
    expect(git(repoDir, ['branch', '--list', 'fix/ai-defect-*']).trim()).toBe('');
    expect(git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main');
  }, 30000);
});

describe('安全审查加固：createdAt 强校验、参数注入防护与 realpath 防符号链接逃逸', () => {
  it('拒绝缺失/为 0/负数的 createdAt 根因卡（即使哈希自洽也返回 INVALID_ROOT_CAUSE_CARD）', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-bad-created-'));
    tempRoots.push(stateDir);
    const stateStore = new StateStore({ stateDir });

    for (const badCreatedAt of [undefined, 0, -10, 'not-a-date']) {
      const base = { ...makeBugCard('bad-created-' + String(badCreatedAt)) };
      if (badCreatedAt === undefined) delete base.createdAt;
      else base.createdAt = badCreatedAt;
      const card = { ...base, rootCauseHash: hashObjectSha256(base) };
      stateStore.saveCard(card);

      const labelGate = verifyGate1Approval({
        ticketId: card.ticketId,
        rootCauseCard: card,
        labels: ['hitl:approved-fix'],
        labelActor: 'real-human',
        labelAppliedAt: Date.now(),
        stateStore,
      });
      expect(labelGate.approved).toBe(false);
      expect(labelGate.reasonCode).toBe('INVALID_ROOT_CAUSE_CARD');

      const local = recordLocalApproval({
        stateStore,
        rootCauseCard: card,
        approvedBy: 'real-human',
      });
      expect(local.ok).toBe(false);
      expect(local.reasonCode).toBe('INVALID_ROOT_CAUSE_CARD');
    }

    // 即使外部塞入有效本地审批，缺 createdAt 卡片同样拒绝且 runDefectSandboxFix 零副作用
    const noCreatedBase = { ticketId: 'bad-created-sbx', title: 'x' };
    const noCreatedCard = { ...noCreatedBase, rootCauseHash: hashObjectSha256(noCreatedBase) };
    stateStore.saveApproval({
      ticketId: noCreatedCard.ticketId,
      approvedBy: 'human-a',
      approvedAt: Date.now(),
      rootCauseHash: noCreatedCard.rootCauseHash,
    });
    expect(
      verifyGate1Approval({
        ticketId: noCreatedCard.ticketId,
        rootCauseCard: noCreatedCard,
        stateStore,
      }).approved
    ).toBe(false);

    const { repoDir, worktreeBaseDir } = await makeTempGitRepo();
    const runnerSpy = vi.fn();
    const sbxRes = await runDefectSandboxFix({
      ticket: { ticketId: noCreatedCard.ticketId },
      rootCauseCard: noCreatedCard,
      repoRoot: repoDir,
      worktreeBaseDir,
      stateStore,
      labels: ['hitl:approved-fix'],
      labelActor: 'human-a',
      labelAppliedAt: Date.now(),
      runner: runnerSpy,
      generateReproductionTests: vi.fn(),
      generateFixPatch: vi.fn(),
    });
    expect(sbxRes.outcome).toBe('blocked_gate1');
    expect(runnerSpy).not.toHaveBeenCalled();
  });

  it('baseRef / baseBranch / remote 参数注入防护：拒绝 - 开头参数，git push 使用 -- 分隔', async () => {
    const { repoDir, worktreeBaseDir } = await makeTempGitRepo();
    const { stateStore, card } = approvedEnv(repoDir);

    for (const badRef of ['--upload-pack=touch /tmp/pwn', '-b main', 'HEAD; touch pwn']) {
      await expect(
        createSandboxWorktree({
          repoRoot: repoDir,
          ticketId: 'inj-ref',
          baseRef: badRef,
          baseDir: worktreeBaseDir,
        })
      ).rejects.toThrow();
    }

    expect(
      assertRemotePrGate({
        allowRemotePr: true,
        env: { DEFECT_TRIAGE_ENABLE_REMOTE_PR: '1' },
        branchName: 'fix/ai-defect-ok',
        baseBranch: '--upload-pack=touch /tmp/pwn',
      })
    ).toEqual({ allowed: false, reasonCode: 'UNSAFE_BASE_BRANCH' });

    // 默认 pushBranch 实现通过 runner 以参数数组 + '--' 执行，不拼接 shell
    const pushCalls = [];
    const recordingRunner = async (cmd, args, opts) => {
      if (cmd === 'git' && Array.isArray(args) && args.includes('push')) {
        pushCalls.push(args);
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      }
      return runCommand(cmd, args, opts);
    };
    const prSpy = vi.fn(async () => ({ prUrl: 'https://example.invalid/pull/1', prNumber: 1 }));
    const res = await runDefectSandboxFix(
      {
        ticket: { ticketId: card.ticketId },
        rootCauseCard: card,
        repoRoot: repoDir,
        worktreeBaseDir,
        linkNodeModules: false,
        stateStore,
        runner: recordingRunner,
        testCommand: [process.execPath, '--test'],
        gateCommands: [],
        allowRemotePr: true,
        env: { ...process.env, DEFECT_TRIAGE_ENABLE_REMOTE_PR: '1' },
        generateReproductionTests: () => [
          { path: 'test/repro.test.mjs', content: RED_TEST_CONTENT },
        ],
        generateFixPatch: () => [
          { path: 'src/calc.mjs', content: 'export function sum(a, b) { return a + b; }\n' },
        ],
        createPullRequest: prSpy,
      },
      30_000
    );
    expect(res.outcome).toBe('pr_created');
    expect(pushCalls).toHaveLength(1);
    expect(pushCalls[0].slice(-5)).toEqual(['push', '-u', '--', 'origin', res.branch]);
    expect(JSON.stringify(pushCalls)).not.toContain('extraheader');

    // 恶意 remote（以 - 开头试图注入 flag）直接拒绝且绝不调用 git push
    const resBadRemote = await runDefectSandboxFix(
      {
        ticket: { ticketId: card.ticketId },
        rootCauseCard: card,
        repoRoot: repoDir,
        worktreeBaseDir,
        linkNodeModules: false,
        stateStore,
        runner: recordingRunner,
        remote: '--upload-pack=touch /tmp/pwn',
        testCommand: [process.execPath, '--test'],
        gateCommands: [],
        allowRemotePr: true,
        env: { ...process.env, DEFECT_TRIAGE_ENABLE_REMOTE_PR: '1' },
        generateReproductionTests: () => [
          { path: 'test/repro.test.mjs', content: RED_TEST_CONTENT },
        ],
        generateFixPatch: () => [
          { path: 'src/calc.mjs', content: 'export function sum(a, b) { return a + b; }\n' },
        ],
        createPullRequest: prSpy,
      },
      30_000
    );
    expect(resBadRemote.outcome).toBe('remote_pr_failed');
    expect(pushCalls).toHaveLength(1);
  }, 60000);

  it('realpath 防护：指向主仓库的符号链接 worktreePath 或 baseDir 均被拒绝，主仓文件零损伤', async () => {
    const { repoDir } = await makeTempGitRepo();
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-sym-link-'));
    tempRoots.push(outer);

    // 1. worktreePath 为指向主仓库（或其子目录）的符号链接：cleanup 拒绝清理
    const linkToRepo = path.join(outer, 'link-to-repo');
    fs.symlinkSync(repoDir, linkToRepo, 'dir');
    await expect(
      cleanupSandboxWorktree({ repoRoot: repoDir, worktreePath: linkToRepo })
    ).rejects.toThrow(/Refused/);

    const subDirInRepo = path.join(repoDir, 'some-subdir');
    fs.mkdirSync(subDirInRepo);
    const linkToSubdir = path.join(outer, 'link-to-subdir');
    fs.symlinkSync(subDirInRepo, linkToSubdir, 'dir');
    await expect(
      cleanupSandboxWorktree({ repoRoot: repoDir, worktreePath: linkToSubdir })
    ).rejects.toThrow(/Refused/);
    expect(fs.existsSync(subDirInRepo)).toBe(true);

    // 2. worktreePath 本身是指向外部临时真目录的符号链接：git worktree remove 失败后也不跟随符号链接删外部目录
    const outsideRealDir = path.join(outer, 'outside-real');
    fs.mkdirSync(outsideRealDir);
    fs.writeFileSync(path.join(outsideRealDir, 'keep.txt'), 'keep me');
    const symlinkToOutside = path.join(outer, 'symlink-to-outside');
    fs.symlinkSync(outsideRealDir, symlinkToOutside, 'dir');
    await cleanupSandboxWorktree({ repoRoot: repoDir, worktreePath: symlinkToOutside });
    expect(fs.existsSync(path.join(outsideRealDir, 'keep.txt'))).toBe(true);

    // 3. baseDir 为指向主仓内部目录的符号链接：createSandboxWorktree 拒绝且不在主仓内生成 wt- 目录
    const baseDirInRepo = path.join(repoDir, 'nested-worktree-target');
    fs.mkdirSync(baseDirInRepo);
    const linkBaseDir = path.join(outer, 'link-base-dir');
    fs.symlinkSync(baseDirInRepo, linkBaseDir, 'dir');
    await expect(
      createSandboxWorktree({
        repoRoot: repoDir,
        ticketId: 'sym-base',
        baseDir: linkBaseDir,
        linkNodeModules: false,
      })
    ).rejects.toThrow(/Refused/);
    expect(fs.readdirSync(baseDirInRepo)).toEqual([]);

    expect(fs.readFileSync(path.join(repoDir, 'src', 'calc.mjs'), 'utf8')).toContain(
      'return a - b;'
    );
    expect(git(repoDir, ['status', '--porcelain']).trim()).toBe('');
  });

  it('bot 审批者明确后缀识别（不误伤 botan 等人类用户名）', () => {
    expect(isBotActor('bot_automation')).toBe(false);
    expect(isBotActor('botan')).toBe(false);
    expect(isBotActor('bot')).toBe(true);
    expect(isBotActor('ops-bot')).toBe(true);
    expect(isBotActor('renovate[bot]')).toBe(true);
    expect(isBotActor('dependabot[bot]')).toBe(true);
    expect(isBotActor('github-actions')).toBe(true);
    expect(isBotActor('   ')).toBe(true);
    expect(isBotActor('  ZhangSan  ')).toBe(false);
  });
});
