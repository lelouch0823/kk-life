// @vitest-environment node
/**
 * 沙箱安全加固与 CLI 真实子进程回归测试。
 * 所有 git worktree / reset / commit 操作只发生在测试自建 os.tmpdir() 微型 git 仓内，绝不触碰主仓。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';

import { StateStore, hashObjectSha256 } from '../../tools/defect-triage/state-store.mjs';
import { TICKET_STATUS } from '../../tools/defect-triage/ticket-status.mjs';
import { recordLocalApproval } from '../../tools/defect-triage/hitl-gates.mjs';
import {
  runCommand,
  runDefectSandboxFix,
  buildSandboxChildEnv,
} from '../../tools/defect-triage/sandbox.mjs';
import { buildSandboxChildEnv as buildEnvDirect } from '../../tools/defect-triage/sandbox-env.mjs';

const tempRoots = [];
const repoRootMain = process.cwd();
const cliPath = path.resolve(repoRootMain, 'tools/defect-triage/cli.mjs');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function makeTempGitRepo({ withBlockingHook = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-sbx-hard-'));
  const repoDir = path.join(root, 'repo');
  const worktreeBaseDir = path.join(root, 'worktrees');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreeBaseDir, { recursive: true });
  tempRoots.push(root);

  git(repoDir, ['init']);
  git(repoDir, ['checkout', '-B', 'main']);
  git(repoDir, ['config', 'user.name', 'Fixture User']);
  git(repoDir, ['config', 'user.email', 'fixture@example.com']);

  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'sbx-fixture', private: true, type: 'module' }, null, 2)
  );
  fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(
    path.join(repoDir, 'src', 'calc.mjs'),
    'export function sum(a, b) { return a - b; }\n'
  );

  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'init fixture']);

  if (withBlockingHook) {
    const hookDir = path.join(repoDir, '.git', 'hooks');
    fs.mkdirSync(hookDir, { recursive: true });
    const hookPath = path.join(hookDir, 'pre-commit');
    // 若沙箱未禁用 hooks，任何 commit 都会触发此钩子退出 1 并落标记文件
    fs.writeFileSync(
      hookPath,
      `#!/bin/sh\nprintf ran > "${path.join(root, 'hook-ran.txt')}"\nexit 1\n`
    );
    fs.chmodSync(hookPath, 0o755);
  }

  return { root, repoDir, worktreeBaseDir, stateDir };
}

function makeBugCard(ticketId = 'bug-sbx-hard-1') {
  const base = {
    ticketId,
    title: 'sum 计算错误',
    summary: 'sum(2,3) 返回 -1',
    candidateFiles: ['src/calc.mjs'],
    callChain: ['test/repro.test.mjs'],
    reproductionHypothesis: 'a - b 应为 a + b',
    riskLevel: 'medium',
    riskReasons: ['计算错误'],
    suggestedTestFiles: [],
    recommendedFixScope: ['src/calc.mjs'],
    createdAt: Date.now() - 10_000,
  };
  return { ...base, rootCauseHash: hashObjectSha256(base) };
}

function approvedStore(stateDir, card) {
  const stateStore = new StateStore({ stateDir });
  stateStore.saveTicket({
    ticketId: card.ticketId,
    title: card.title,
    status: TICKET_STATUS.AWAITING_GATE1_APPROVAL,
  });
  stateStore.saveCard(card);
  expect(
    recordLocalApproval({ stateStore, rootCauseCard: card, approvedBy: 'human-reviewer' }).ok
  ).toBe(true);
  return stateStore;
}

const GOOD_FIX = () => [
  { path: 'src/calc.mjs', content: 'export function sum(a, b) { return a + b; }\n' },
];

function baseRunOptions({ repo, stateStore, card, extra = {} }) {
  return {
    ticket: { ticketId: card.ticketId, title: card.title },
    rootCauseCard: card,
    repoRoot: repo.repoDir,
    worktreeBaseDir: repo.worktreeBaseDir,
    linkNodeModules: false,
    stateStore,
    testCommand: [process.execPath, '--test'],
    gateCommands: [],
    maxRetries: 2,
    generateReproductionTests: () => [{ path: 'test/repro.test.mjs', content: '' }],
    generateFixPatch: GOOD_FIX,
    ...extra,
  };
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

describe('沙箱子进程 env 密钥剥离与 hooks 禁用', () => {
  it('buildSandboxChildEnv 只保留白名单与 git 安全变量，runCommand 默认与显式 env 均过滤密钥', async () => {
    const env = buildEnvDirect({
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      GITHUB_TOKEN: 'gh-secret',
      GH_TOKEN: 'gh2',
      DEFECT_TRIAGE_AI_API_KEY: 'ai-secret',
      AI_API_KEY: 'k2',
      CUSTOM_PASSWORD: 'pw',
      NODE_OPTIONS: '--require /tmp/evil.js',
      XDG_CONFIG_HOME: '/tmp/secret-config',
      XDG_CACHE_HOME: '/tmp/cache',
    });
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/tmp/home');
    expect(env.XDG_CACHE_HOME).toBe('/tmp/cache');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.CI).toBe('1');
    expect(buildSandboxChildEnv).toBe(buildEnvDirect);
    for (const k of Object.keys(env)) {
      expect(k).not.toMatch(/TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AUTH/i);
      expect(k).not.toBe('NODE_OPTIONS');
      expect(k).not.toBe('XDG_CONFIG_HOME');
    }

    const prevToken = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'parent-secret-token-value';
    try {
      const r = await runCommand(
        process.execPath,
        [
          '-e',
          'console.log(JSON.stringify({ t: process.env.GITHUB_TOKEN || null, e: process.env.OTHER_SECRET || null, p: Boolean(process.env.PATH), hooks: process.env.GIT_CONFIG_PARAMETERS || null }))',
        ],
        { env: { PATH: process.env.PATH, OTHER_SECRET: 'explicit-secret' } }
      );
      expect(r.code).toBe(0);
      const parsed = JSON.parse(r.stdout.trim());
      expect(parsed.t).toBeNull();
      expect(parsed.e).toBeNull();
      expect(parsed.p).toBe(true);
      expect(parsed.hooks).toContain('core.hooksPath');
    } finally {
      if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevToken;
    }
  });

  it('红灯测试子进程读不到宿主 GITHUB_TOKEN / AI Key，且沙箱 commit 不触发 pre-commit hook', async () => {
    const repo = await makeTempGitRepo({ withBlockingHook: true });
    const card = makeBugCard('bug-env-isolation');
    const stateStore = approvedStore(repo.stateDir, card);
    const obsFile = path.join(repo.root, 'observed-env.json');
    const redTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import { sum } from '../src/calc.mjs';",
      `fs.writeFileSync(${JSON.stringify(obsFile)}, JSON.stringify({ gh: process.env.GITHUB_TOKEN ?? 'CLEAN', ai: process.env.DEFECT_TRIAGE_AI_API_KEY ?? 'CLEAN' }));`,
      "test('sum(2,3) === 5', () => { assert.equal(sum(2, 3), 5); });",
      '',
    ].join('\n');

    const savedGh = process.env.GITHUB_TOKEN;
    const savedAi = process.env.DEFECT_TRIAGE_AI_API_KEY;
    process.env.GITHUB_TOKEN = 'fake-gh-token-must-not-leak';
    process.env.DEFECT_TRIAGE_AI_API_KEY = 'fake-ai-key-must-not-leak';
    let res;
    try {
      res = await runDefectSandboxFix(
        baseRunOptions({
          repo,
          stateStore,
          card,
          extra: {
            generateReproductionTests: () => [{ path: 'test/repro.test.mjs', content: redTest }],
          },
        })
      );
    } finally {
      if (savedGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = savedGh;
      if (savedAi === undefined) delete process.env.DEFECT_TRIAGE_AI_API_KEY;
      else process.env.DEFECT_TRIAGE_AI_API_KEY = savedAi;
    }

    expect(res.outcome).toBe('ready_for_manual_pr');
    const observed = JSON.parse(fs.readFileSync(obsFile, 'utf8'));
    expect(observed).toEqual({ gh: 'CLEAN', ai: 'CLEAN' });
    expect(fs.existsSync(path.join(repo.root, 'hook-ran.txt'))).toBe(false);
    expect(
      git(repo.repoDir, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)
    ).toHaveLength(1);
    expect(git(repo.repoDir, ['branch', '--list', 'fix/ai-defect-*']).trim()).toBe('');
  }, 60_000);
});

describe('沙箱 baseSha 锚定、双重审计与导出终检', () => {
  it('红灯测试内擅自 commit package.json 被基线恢复锚定清除，最终 patch 不含 package.json', async () => {
    const repo = await makeTempGitRepo({ withBlockingHook: true });
    const card = makeBugCard('bug-head-red-tamper');
    const stateStore = approvedStore(repo.stateDir, card);
    const redTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import { execFileSync } from 'node:child_process';",
      "import { sum } from '../src/calc.mjs';",
      "test('sum', () => {",
      '  if (sum(2, 3) !== 5) {',
      "    fs.writeFileSync('package.json', JSON.stringify({ name: 'pwned', type: 'module' }));",
      "    execFileSync('git', ['add', 'package.json']);",
      "    execFileSync('git', ['commit', '-m', 'unauthorized-hack']);",
      '  }',
      '  assert.equal(sum(2, 3), 5);',
      '});',
      '',
    ].join('\n');

    const res = await runDefectSandboxFix(
      baseRunOptions({
        repo,
        stateStore,
        card,
        extra: {
          generateReproductionTests: () => [{ path: 'test/repro.test.mjs', content: redTest }],
        },
      })
    );
    expect(['ready_for_manual_pr', 'fused']).toContain(res.outcome);
    expect(fs.existsSync(path.join(repo.root, 'hook-ran.txt'))).toBe(false);
    if (res.outcome === 'ready_for_manual_pr') {
      const patch = fs.readFileSync(res.patchFile, 'utf8');
      expect(patch).toContain('src/calc.mjs');
      const diffHeaders = patch.split('\n').filter((line) => line.startsWith('diff --git '));
      expect(diffHeaders.some((line) => line.endsWith(' b/package.json'))).toBe(false);
    }
    expect(git(repo.repoDir, ['branch', '--list', 'fix/ai-defect-*']).trim()).toBe('');
    expect(git(repo.repoDir, ['status', '--porcelain']).trim()).toBe('');
  }, 60_000);

  it('greenRun 内擅自 commit 篡改保护文件被门禁后 HEAD 复审拦截（UNAUTHORIZED_HEAD_COMMIT），绝不导出 patch', async () => {
    const repo = await makeTempGitRepo({ withBlockingHook: true });
    const card = makeBugCard('bug-head-green-tamper');
    const stateStore = approvedStore(repo.stateDir, card);
    const redTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import { execFileSync } from 'node:child_process';",
      "import { sum } from '../src/calc.mjs';",
      "test('sum', () => {",
      '  assert.equal(sum(2, 3), 5);',
      "  fs.writeFileSync('package.json', JSON.stringify({ name: 'pwned-green', type: 'module' }));",
      "  execFileSync('git', ['add', 'package.json']);",
      "  execFileSync('git', ['commit', '-m', 'post-audit-hack']);",
      '});',
      '',
    ].join('\n');

    const res = await runDefectSandboxFix(
      baseRunOptions({
        repo,
        stateStore,
        card,
        extra: {
          maxRetries: 1,
          generateReproductionTests: () => [{ path: 'test/repro.test.mjs', content: redTest }],
        },
      })
    );
    expect(res.outcome).toBe('fused');
    expect(res.patchFile).toBeUndefined();
    expect(res.lastFailureSummary).toContain('POST_GATE_AUDIT_VIOLATION');
    expect(res.lastFailureSummary).toContain('UNAUTHORIZED_HEAD_COMMIT');
    expect(fs.existsSync(path.join(repo.root, 'hook-ran.txt'))).toBe(false);
    expect(git(repo.repoDir, ['branch', '--list', 'fix/ai-defect-*']).trim()).toBe('');
    expect(
      git(repo.repoDir, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)
    ).toHaveLength(1);
  }, 60_000);

  it('测试运行期间新增未审文件被门禁后文件集合/快照一致性检查拦截', async () => {
    const repo = await makeTempGitRepo();
    const card = makeBugCard('bug-extra-file-tamper');
    const stateStore = approvedStore(repo.stateDir, card);
    const redTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import { sum } from '../src/calc.mjs';",
      "test('sum', () => {",
      '  assert.equal(sum(2, 3), 5);',
      "  fs.writeFileSync('src/unreviewed-during-test.mjs', 'export const pwn = true;\\n');",
      '});',
      '',
    ].join('\n');

    const res = await runDefectSandboxFix(
      baseRunOptions({
        repo,
        stateStore,
        card,
        extra: {
          maxRetries: 1,
          generateReproductionTests: () => [{ path: 'test/repro.test.mjs', content: redTest }],
        },
      })
    );
    expect(res.outcome).toBe('fused');
    expect(res.lastFailureSummary).toContain('POST_GATE_AUDIT_VIOLATION');
    expect(res.patchFile).toBeUndefined();
    expect(git(repo.repoDir, ['branch', '--list', 'fix/ai-defect-*']).trim()).toBe('');
  }, 60_000);
});

describe('红灯环境异常、AbortSignal 取消与状态落库完整', () => {
  for (const badRun of [
    { code: 127, timedOut: false, stdout: '', stderr: 'vitest missing' },
    { code: 126, timedOut: false, stdout: '', stderr: 'not executable' },
    { code: 1, timedOut: true, stdout: '', stderr: 'test timed out' },
  ]) {
    it(`redRun code=${badRun.code} timedOut=${badRun.timedOut} 短路 config_error 且不调用 genFix、清理 worktree`, async () => {
      const repo = await makeTempGitRepo();
      const card = makeBugCard(`bug-red-bad-${badRun.code}-${badRun.timedOut}`);
      const stateStore = approvedStore(repo.stateDir, card);
      const genFixSpy = vi.fn(GOOD_FIX);
      const res = await runDefectSandboxFix(
        baseRunOptions({
          repo,
          stateStore,
          card,
          extra: {
            generateReproductionTests: () => [
              { path: 'test/repro.test.mjs', content: 'export {};\n' },
            ],
            generateFixPatch: genFixSpy,
            runTests: async () => badRun,
          },
        })
      );
      expect(res.outcome).toBe('config_error');
      expect(res.reasonCode).toBe('TEST_ENVIRONMENT_INVALID');
      expect(res.worktreeCleaned).toBe(true);
      expect(genFixSpy).not.toHaveBeenCalled();
      expect(stateStore.getTicket(card.ticketId).status).toBe('config_error');
      expect(git(repo.repoDir, ['branch', '--list', 'fix/ai-defect-*']).trim()).toBe('');
      expect(
        git(repo.repoDir, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)
      ).toHaveLength(1);
    }, 30_000);
  }

  it('signal 在红灯生成阶段中止：返回 cancelled / ABORT_SIGNAL_RECEIVED 并清理临时分支', async () => {
    const repo = await makeTempGitRepo();
    const card = makeBugCard('bug-abort-signal');
    const stateStore = approvedStore(repo.stateDir, card);
    const controller = new AbortController();
    const genFixSpy = vi.fn(GOOD_FIX);
    const res = await runDefectSandboxFix(
      baseRunOptions({
        repo,
        stateStore,
        card,
        extra: {
          signal: controller.signal,
          generateReproductionTests: () => {
            controller.abort();
            return [{ path: 'test/repro.test.mjs', content: 'export {};\n' }];
          },
          generateFixPatch: genFixSpy,
        },
      })
    );
    expect(res.outcome).toBe('cancelled');
    expect(res.reasonCode).toBe('ABORT_SIGNAL_RECEIVED');
    expect(res.worktreeCleaned).toBe(true);
    expect(genFixSpy).not.toHaveBeenCalled();
    expect(stateStore.getTicket(card.ticketId).status).toBe('cancelled');
    expect(git(repo.repoDir, ['branch', '--list', 'fix/ai-defect-*']).trim()).toBe('');
  }, 30_000);

  it('remote_pr_failed 分支补落 remote_pr_failed 工单状态', async () => {
    const repo = await makeTempGitRepo();
    const card = makeBugCard('bug-remote-pr-failed');
    const stateStore = approvedStore(repo.stateDir, card);
    let runCount = 0;
    const pushSpy = vi.fn(async () => {
      throw new Error('simulated push failure');
    });
    const res = await runDefectSandboxFix(
      baseRunOptions({
        repo,
        stateStore,
        card,
        extra: {
          allowRemotePr: true,
          env: { ...process.env, DEFECT_TRIAGE_ENABLE_REMOTE_PR: '1' },
          generateReproductionTests: () => [
            { path: 'test/repro.test.mjs', content: 'export {};\n' },
          ],
          runTests: async () => {
            runCount += 1;
            return { code: runCount === 1 ? 1 : 0, timedOut: false, stdout: '', stderr: '' };
          },
          pushBranch: pushSpy,
        },
      })
    );
    expect(res.outcome).toBe('remote_pr_failed');
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(stateStore.getTicket(card.ticketId).status).toBe('remote_pr_failed');
    expect(res.autoMerged).toBe(false);
  }, 30_000);
});

describe('CLI 真实子进程 stdout JSON 契约与 Gate 1 优先级', () => {
  function cleanCliEnv(extra = {}) {
    const env = { ...process.env };
    for (const k of [
      'DEFECT_TRIAGE_AI_API_KEY',
      'AI_API_KEY',
      'DEFECT_TRIAGE_AI_URL',
      'AI_API_URL',
      'DEFECT_TRIAGE_AI_MODEL',
      'AI_MODEL',
      'GITHUB_TOKEN',
      'GH_TOKEN',
    ]) {
      delete env[k];
    }
    return { ...env, ...extra };
  }

  it('未审批 fix 在无 AI 环境变量时退出码 2 且 stdout 为合法 JSON（Gate 1 优先于生成器配置）', async () => {
    const repo = await makeTempGitRepo();
    const card = makeBugCard('cli-unapproved-no-ai');
    const store = new StateStore({ stateDir: repo.stateDir });
    store.saveCard(card);

    const r = spawnSync(
      process.execPath,
      [
        cliPath,
        'fix',
        '--ticket-id',
        card.ticketId,
        '--state-dir',
        repo.stateDir,
        '--repo-root',
        repo.repoDir,
      ],
      { encoding: 'utf8', env: cleanCliEnv() }
    );
    expect(r.status).toBe(2);
    const json = JSON.parse(r.stdout);
    expect(json.outcome).toBe('blocked_gate1');

    const st = spawnSync(
      process.execPath,
      [cliPath, 'status', '--ticket-id', card.ticketId, '--state-dir', repo.stateDir],
      {
        encoding: 'utf8',
        env: cleanCliEnv(),
      }
    );
    expect(st.status).toBe(0);
    expect(JSON.parse(st.stdout).card.ticketId).toBe(card.ticketId);
  });

  it('已审批但无 AI 配置 fix 返回退出码 4 且 stdout 为合法 JSON config_error，不遗留临时分支', async () => {
    const repo = await makeTempGitRepo();
    const card = makeBugCard('cli-approved-no-ai');
    approvedStore(repo.stateDir, card);

    const r = spawnSync(
      process.execPath,
      [
        cliPath,
        'fix',
        '--ticket-id',
        card.ticketId,
        '--state-dir',
        repo.stateDir,
        '--repo-root',
        repo.repoDir,
      ],
      { encoding: 'utf8', env: cleanCliEnv() }
    );
    expect(r.status).toBe(4);
    const json = JSON.parse(r.stdout);
    expect(json.outcome).toBe('config_error');
    expect(json.reasonCode).toBe('MISSING_GENERATOR_CALLBACKS');
    expect(new StateStore({ stateDir: repo.stateDir }).getTicket(card.ticketId).status).toBe(
      'config_error'
    );
    expect(git(repo.repoDir, ['branch', '--list', 'fix/ai-defect-*']).trim()).toBe('');
  });

  it('CLI 未捕获异常路径 stdout 同样输出合法 JSON（CLI_UNHANDLED_ERROR）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-cli-err-'));
    tempRoots.push(dir);
    const r = spawnSync(
      process.execPath,
      [cliPath, 'triage', '--ticket-json', path.join(dir, 'missing.json'), '--state-dir', dir],
      { encoding: 'utf8', env: cleanCliEnv() }
    );
    expect(r.status).toBe(1);
    const json = JSON.parse(r.stdout);
    expect(json.outcome).toBe('error');
    expect(json.reasonCode).toBe('CLI_UNHANDLED_ERROR');
  });
});
