// @vitest-environment node
/**
 * 纵深安全加固回归：根因卡防走私、恢复卡路径二次校验、GitHub 仓库权限、保护路径与 CLI 注入、
 * patch 导出终检、同 UID 子进程隔离与属主恢复、push token 隔离、webhook 时间戳与 AI 响应限长。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';

import { StateStore, hashObjectSha256, safeTicketId } from '../../tools/defect-triage/state-store.mjs';
import {
  encodeCardComment,
  decodeCardFromCommentBody,
  sanitizeBotText,
  fetchAllGithubPages,
  fetchLatestRootCauseCardFromIssue,
  fetchIssueLabelsAndApprovalAudit,
  fetchGithubCollaboratorPermission,
  extractApprovalLabelAuditFromTimeline,
} from '../../tools/defect-triage/github-bridge.mjs';
import { buildGithubTicketId } from '../../tools/defect-triage/ticket-id.mjs';
import { main, validateCardPathsForRepo } from '../../tools/defect-triage/cli.mjs';
import {
  isProtectedPath,
  isTestFilePath,
  normalizeRelPath,
} from '../../tools/defect-triage/protected-paths.mjs';
import {
  runCommand,
  resolveRunTestExecutor,
  validateExportedPatch,
  parseDiffHeaderPaths,
  buildDefaultPushBranch,
  runDefectSandboxFix,
} from '../../tools/defect-triage/sandbox.mjs';
import {
  verifyWebhookSignature,
  computeTimestampedHmacSha256,
  createDefectWebhookServer,
} from '../../tools/defect-triage/webhook.mjs';
import { assertSafeAiEndpoint, createHttpAiClient } from '../../tools/defect-triage/ai-client.mjs';
import { triageTicket } from '../../tools/defect-triage/triage.mjs';

const tempDirs = [];
const servers = [];
const T_CARD = Date.parse('2026-12-31T01:00:00Z');
const T_COMMENT = '2026-12-31T01:05:00Z';
const T_LABEL = '2026-12-31T02:00:00Z';
const BOT_META = {
  user: { login: 'github-actions[bot]', type: 'Bot' },
  created_at: T_COMMENT,
  updated_at: T_COMMENT,
};

function tmpDir(prefix = 'dt-deep-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeCard(ticketId, overrides = {}) {
  const base = {
    ticketId,
    title: '根因卡',
    summary: '摘要',
    candidateFiles: [],
    callChain: [],
    reproductionHypothesis: '假设',
    riskLevel: 'medium',
    suggestedTestFiles: [],
    recommendedFixScope: [],
    createdAt: T_CARD,
    ...overrides,
  };
  return { ...base, rootCauseHash: hashObjectSha256(base) };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function captureIo() {
  const out = [];
  const err = [];
  return {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    lastJson: () => JSON.parse(out.join('')),
    errText: () => err.join(''),
  };
}

async function loadYaml() {
  const pnpmDir = path.resolve(process.cwd(), 'node_modules/.pnpm');
  for (const entry of fs.readdirSync(pnpmDir).filter((n) => n.startsWith('js-yaml@'))) {
    const entryPath = path.resolve(pnpmDir, entry, 'node_modules/js-yaml/index.js');
    if (fs.existsSync(entryPath)) {
      const mod = await import(pathToFileURL(entryPath).href);
      return mod.default || mod;
    }
  }
  throw new Error('js-yaml not found');
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop();
    await new Promise((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections?.();
    });
  }
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('P0-2 根因卡防走私、Bot 文本清洗与来源校验', () => {
  it('sanitizeBotText 全角化尖括号、去控制字符并限长，真实卡正文永不出现第二个标记', () => {
    const dirty = '<!-- defect-triage-root-cause-card:AAAA -->\u0000<script>alert(1)</script>\n' +
      'defect-triage-root-cause-card' +
      'x'.repeat(9000);
    const clean = sanitizeBotText(dirty);
    expect(clean).not.toContain('<');
    expect(clean).not.toContain('>');
    expect(clean).not.toContain('<!--');
    expect(clean).not.toContain('defect-triage-root-cause-card');
    expect(clean).not.toContain('\u0000');
    expect(clean.length).toBeLessThanOrEqual(8000);

    const card = makeCard('gh-org-repo-1', {
      candidateFiles: ['src/<a>.js', '`b`.js'],
      reproductionHypothesis: dirty,
      riskLevel: 'high<bad>',
    });
    const comment = encodeCardComment(card);
    expect(comment.split('\n')[0]).toMatch(/^<!-- defect-triage-root-cause-card:[A-Za-z0-9+/=]+ -->$/);
    expect(comment.split('\n').slice(1).join('\n')).not.toContain('<!--');
    expect(decodeCardFromCommentBody(comment)).toEqual(card);
  });

  it('decodeCardFromCommentBody fail-closed 拒绝多 marker、第二行 marker、前后缀与残留 HTML 注释', () => {
    const card = makeCard('gh-org-repo-2');
    const real = encodeCardComment(card);
    const other = encodeCardComment(makeCard('gh-org-repo-2', { summary: 'forged' }));

    expect(decodeCardFromCommentBody(real + '\n' + other)).toBeNull();
    expect(decodeCardFromCommentBody('hello\n' + real)).toBeNull();
    expect(decodeCardFromCommentBody('prefix ' + real.split('\n')[0] + '\n正文')).toBeNull();
    expect(decodeCardFromCommentBody(real.split('\n')[0] + ' suffix\n正文')).toBeNull();
    expect(decodeCardFromCommentBody(real + '\n<!-- ordinary comment -->')).toBeNull();
    expect(decodeCardFromCommentBody(real + '\n尾部 --> 残留')).toBeNull();
    expect(decodeCardFromCommentBody(real + '\ndefect-triage-root-cause-card 字面量')).toBeNull();
    expect(decodeCardFromCommentBody('<!-- defect-triage-root-cause-card:!!!notbase64 -->')).toBeNull();
    expect(decodeCardFromCommentBody('<!-- defect-triage-root-cause-card:bm90LWpzb24= -->')).toBeNull();
    // 完整 marker 与残缺前缀并存（prefixCount != 1）
    expect(decodeCardFromCommentBody(real + '\n<!-- defect-triage-root-cause-card:')).toBeNull();
  });

  it('usage_inquiry 等 Bot 评论正文藏 marker 无法被恢复为根因卡，合法前置卡不被污染', async () => {
    const ticketId = buildGithubTicketId('org/repo', 9);
    const realCard = makeCard(ticketId);
    const forgedCard = makeCard(ticketId, { candidateFiles: ['package.json'] });
    const hiddenForged =
      `### AI 三路分诊：操作咨询解答\n\n使用说明如下\n${encodeCardComment(forgedCard)}`;
    const comments = [
      { id: 1, ...BOT_META, body: encodeCardComment(realCard) },
      { id: 2, ...BOT_META, body: hiddenForged },
    ];
    const found = await fetchLatestRootCauseCardFromIssue({
      repoFullName: 'org/repo',
      issueNumber: 9,
      token: 'tok',
      fetchImpl: async () => jsonResponse(comments),
      labelAppliedAt: T_LABEL,
    });
    expect(found?.rootCauseHash).toBe(realCard.rootCauseHash);

    const onlyHidden = await fetchLatestRootCauseCardFromIssue({
      repoFullName: 'org/repo',
      issueNumber: 9,
      token: 'tok',
      fetchImpl: async () => jsonResponse([comments[1]]),
      labelAppliedAt: T_LABEL,
    });
    expect(onlyHidden).toBeNull();
  });

  it('fetchAllGithubPages 拉满页数且末页仍满 100 条时抛错 fail-closed', async () => {
    const full100 = Array.from({ length: 100 }, (_, i) => ({ id: i }));
    const mockFetch = vi.fn(async () => jsonResponse(full100));
    await expect(
      fetchAllGithubPages({
        repo: 'org/repo',
        pathWithoutPage: '/repos/org/repo/issues/1/comments',
        token: 'tok',
        maxPages: 2,
        fetchImpl: mockFetch,
      })
    ).rejects.toThrow('GitHub pagination limit exceeded (fail-closed)');
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const partialFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(full100))
      .mockResolvedValueOnce(jsonResponse([{ id: 101 }]));
    const all = await fetchAllGithubPages({
      repo: 'org/repo',
      pathWithoutPage: '/repos/org/repo/issues/1/comments',
      token: 'tok',
      maxPages: 5,
      fetchImpl: partialFetch,
    });
    expect(all).toHaveLength(101);
  });
});

describe('C10 审批人仓库权限与 timeline actor 类型核验', () => {
  it('extractApprovalLabelAuditFromTimeline 携带 labelActorType，权限仅认可 write/maintain/admin', async () => {
    const audit = extractApprovalLabelAuditFromTimeline([
      {
        event: 'labeled',
        label: { name: 'hitl:approved-fix' },
        actor: { login: 'alice', type: 'User' },
        created_at: T_LABEL,
      },
    ]);
    expect(audit).toEqual({ labelActor: 'alice', labelAppliedAt: T_LABEL, labelActorType: 'User' });

    for (const perm of ['read', 'triage', 'none']) {
      const fetchImpl = vi.fn(async (url) => {
        if (url.endsWith('/issues/3')) return jsonResponse({ labels: ['hitl:approved-fix'] });
        if (url.includes('/timeline')) {
          return jsonResponse([
            {
              event: 'labeled',
              label: { name: 'hitl:approved-fix' },
              actor: { login: 'alice', type: 'User' },
              created_at: T_LABEL,
            },
          ]);
        }
        if (url.includes('/collaborators/alice/permission')) {
          return jsonResponse({ permission: perm, role_name: perm });
        }
        return jsonResponse({}, 404);
      });
      const res = await fetchIssueLabelsAndApprovalAudit({
        repoFullName: 'org/repo',
        issueNumber: 3,
        token: 'tok',
        fetchImpl,
      });
      expect(res.labelActor).toBeNull();
      expect(res.labelPermissionDenied).toBe(true);
    }

    for (const perm of ['write', 'maintain', 'admin']) {
      const fetchImpl = vi.fn(async (url) => {
        if (url.endsWith('/permission')) return jsonResponse({ permission: perm });
        throw new Error('unexpected url ' + url);
      });
      const p = await fetchGithubCollaboratorPermission({
        repoFullName: 'org/repo',
        username: 'alice-dev',
        token: 'tok',
        fetchImpl,
      });
      expect(p.allowed).toBe(true);
      expect(fetchImpl.mock.calls[0][0]).toBe(
        `https://api.github.com/repos/org/repo/collaborators/alice-dev/permission`
      );
    }

    // 404 与非 User actor 均拒绝；危险 username 直接拒绝且不发请求
    const p404 = await fetchGithubCollaboratorPermission({
      repoFullName: 'org/repo',
      username: 'alice',
      token: 'tok',
      fetchImpl: async () => jsonResponse({}, 404),
    });
    expect(p404.allowed).toBe(false);
    const badUserFetch = vi.fn();
    const badUser = await fetchGithubCollaboratorPermission({
      repoFullName: 'org/repo',
      username: 'alice/../evil',
      token: 'tok',
      fetchImpl: badUserFetch,
    });
    expect(badUser.allowed).toBe(false);
    expect(badUserFetch).not.toHaveBeenCalled();

    const botAudit = await fetchIssueLabelsAndApprovalAudit({
      repoFullName: 'org/repo',
      issueNumber: 3,
      token: 'tok',
      fetchImpl: async (url) => {
        if (url.endsWith('/issues/3')) return jsonResponse({ labels: ['hitl:approved-fix'] });
        if (url.includes('/timeline')) {
          return jsonResponse([
            {
              event: 'labeled',
              label: { name: 'hitl:approved-fix' },
              actor: { login: 'human-looking-name', type: 'Bot' },
              created_at: T_LABEL,
            },
          ]);
        }
        throw new Error('should not query collaborator permission for Bot type');
      },
    });
    expect(botAudit.labelActor).toBeNull();
    expect(botAudit.labelPermissionDenied).toBe(true);
  });

  it('CLI github-context 对 read/triage 权限与走私路径卡 fail-closed，write 权限正常卡落库', async () => {
    const repoRoot = tmpDir('dt-ctx-repo-');
    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'src/real.mjs'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(repoRoot, 'package.json'), '{"name":"fixture"}\n');
    const issueNumber = 21;
    const ticketId = buildGithubTicketId('org/repo', issueNumber);

    const buildFetch = ({ permission, card }) =>
      vi.fn(async (url) => {
        const u = new URL(url);
        if (u.pathname === '/repos/org/repo/issues/21') {
          return jsonResponse({ labels: [{ name: 'hitl:approved-fix' }] });
        }
        if (u.pathname.endsWith('/timeline')) {
          return jsonResponse([
            {
              event: 'labeled',
              label: { name: 'hitl:approved-fix' },
              actor: { login: 'lead-li', type: 'User' },
              created_at: T_LABEL,
            },
          ]);
        }
        if (u.pathname.includes('/collaborators/')) {
          return jsonResponse({ permission });
        }
        if (u.pathname.endsWith('/comments')) {
          return jsonResponse([{ id: 1, ...BOT_META, body: encodeCardComment(card) }]);
        }
        return jsonResponse({}, 404);
      });

    // 1. triage 权限：即便卡合法也拒绝，ctx 返回退出码 1 且不存卡
    const dir1 = tmpDir('dt-ctx-state1-');
    const io1 = captureIo();
    const code1 = await main(
      ['github-context', '--repo', 'org/repo', '--issue-number', '21', '--state-dir', dir1, '--repo-root', repoRoot],
      {
        env: { GITHUB_TOKEN: 'tok' },
        fetchImpl: buildFetch({ permission: 'triage', card: makeCard(ticketId, { candidateFiles: ['src/real.mjs'] }) }),
        stdout: io1.stdout,
        stderr: io1.stderr,
      }
    );
    expect(code1).toBe(1);
    expect(io1.lastJson().labelPermissionDenied).toBe(true);
    expect(io1.lastJson().hasCard).toBe(false);
    expect(new StateStore({ stateDir: dir1 }).getCard(ticketId)).toBeNull();

    // 2. write 权限但 candidateFiles 指向 package.json 走私目标：拒绝且不落库
    const dir2 = tmpDir('dt-ctx-state2-');
    const io2 = captureIo();
    const code2 = await main(
      ['github-context', '--repo', 'org/repo', '--issue-number', '21', '--state-dir', dir2, '--repo-root', repoRoot],
      {
        env: { GITHUB_TOKEN: 'tok' },
        fetchImpl: buildFetch({
          permission: 'write',
          card: makeCard(ticketId, { candidateFiles: ['package.json'] }),
        }),
        stdout: io2.stdout,
        stderr: io2.stderr,
      }
    );
    expect(code2).toBe(1);
    expect(io2.lastJson().reasonCode).toBe('CARD_PROTECTED_PATH');
    expect(new StateStore({ stateDir: dir2 }).getCard(ticketId)).toBeNull();

    // 3. write/admin 权限 + 真实存在的业务路径：恢复成功
    const dir3 = tmpDir('dt-ctx-state3-');
    const io3 = captureIo();
    const code3 = await main(
      ['github-context', '--repo', 'org/repo', '--issue-number', '21', '--state-dir', dir3, '--repo-root', repoRoot],
      {
        env: { GITHUB_TOKEN: 'tok' },
        fetchImpl: buildFetch({
          permission: 'admin',
          card: makeCard(ticketId, { candidateFiles: ['src/real.mjs'] }),
        }),
        stdout: io3.stdout,
        stderr: io3.stderr,
      }
    );
    expect(code3).toBe(0);
    expect(io3.lastJson().labelPermission).toBe('admin');
    expect(new StateStore({ stateDir: dir3 }).getCard(ticketId)).not.toBeNull();

    // 4. 不存在的候选文件与 ../ 逃逸同样判无效卡
    for (const badList of [['missing-no-such.js'], ['../outside.js']]) {
      const c = makeCard(ticketId, { candidateFiles: badList });
      const chk = validateCardPathsForRepo(c, repoRoot);
      expect(chk.ok).toBe(false);
    }
  });

  it('CLI fix 拒绝保护路径卡，并对 --repo 下无仓库写权限的 labelActor 拒绝进入沙箱', async () => {
    const repoRoot = tmpDir('dt-fix-repo-');
    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'src/calc.mjs'), 'export const sum = (a,b) => a + b;\n');
    fs.writeFileSync(path.join(repoRoot, 'package.json'), '{"name":"fixture"}\n');

    const badCard = makeCard('gh-org-repo-31', { candidateFiles: ['package.json'] });
    const stateDir = tmpDir('dt-fix-state-');
    const store = new StateStore({ stateDir });
    store.saveCard(badCard);
    const io1 = captureIo();
    const code1 = await main(
      ['fix', '--ticket-id', badCard.ticketId, '--state-dir', stateDir, '--repo-root', repoRoot, '--labels', 'hitl:approved-fix', '--label-actor', 'alice', '--label-applied-at', String(T_LABEL)],
      { env: {}, stdout: io1.stdout, stderr: io1.stderr }
    );
    expect(code1).toBe(2);
    expect(io1.lastJson().outcome).toBe('blocked_gate1');
    expect(io1.lastJson().reasonCode).toBe('CARD_PROTECTED_PATH');

    const goodCard = makeCard('gh-org-repo-32', { candidateFiles: ['src/calc.mjs'] });
    store.saveCard(goodCard);
    const io2 = captureIo();
    const code2 = await main(
      ['fix', '--ticket-id', goodCard.ticketId, '--state-dir', stateDir, '--repo-root', repoRoot, '--repo', 'org/repo', '--labels', 'hitl:approved-fix', '--label-actor', 'alice', '--label-applied-at', String(T_LABEL)],
      {
        env: { GITHUB_TOKEN: 'tok' },
        fetchImpl: async () => jsonResponse({ permission: 'read' }),
        stdout: io2.stdout,
        stderr: io2.stderr,
      }
    );
    expect(code2).toBe(2);
    expect(io2.lastJson().reasonCode).toBe('GATE1_LABEL_ACTOR_NO_REPO_PERMISSION');
  });
});

describe('P0-3 / C8 / C9 保护路径、测试文件参数与导出 patch 终检', () => {
  it('normalizeRelPath 消除 ./ 与重复斜杠、拒绝 ..，isProtectedPath 大小写不敏感并拦截新增保护项与 - 段', () => {
    expect(normalizeRelPath('././a/./b.js')).toBe('a/b.js');
    expect(normalizeRelPath('a//b.js')).toBe('a/b.js');
    expect(normalizeRelPath('a/../b.js')).toBe('');
    expect(normalizeRelPath('../b.js')).toBe('');
    expect(normalizeRelPath('.')).toBe('');

    const blocked = [
      'functions/lib/authz/./generated/x.wasm',
      'functions/lib/authz/runtime.js',
      'tools/defect-triage/sandbox.mjs',
      '.GitHub/workflows/x.yml',
      'Package.json',
      'PACKAGE.JSON',
      '.ENV.local',
      '.npmrc',
      'sub/dir/.NPMRC',
      '.pnpmfile.cjs',
      'pnpmfile.cjs',
      '.gitmodules',
      '.gitattributes',
      'AGENTS.md',
      'docs/agents.md',
      '.dev.vars',
      '.dev.vars.local',
      '.trellis/spec.md',
      '.agent/rule.md',
      '.agents/skill.md',
      '.augment/rules/Image.md',
      '.defect-triage/state.json',
      '.claude/settings.json',
      '.codex/config.toml',
      'CLAUDE.md',
      '.gitignore',
      'prettier.config.mjs',
      'prettier.config.cjs',
      'playwright.e2e-features.config.ts',
      'vitest.unit.config.mjs',
      'eslint.custom.config.js',
      'vite.preview.config.ts',
      'policy',
      'scripts',
      '.github',
      'tools',
      'migrations',
      '--config=evil.test.js',
      'test/--grep.test.js',
      'dir/-x/file.js',
      'src/bad\nfile.js',
      'a/../src/calc.mjs',
      '.GIT/config',
    ];
    for (const p of blocked) expect(isProtectedPath(p), p).toBe(true);
    expect(isProtectedPath('src/正常.js')).toBe(false);
    expect(isProtectedPath('src/calc.mjs')).toBe(false);

    expect(isTestFilePath('--config=evil.test.js')).toBe(false);
    expect(isTestFilePath('-foo.test.js')).toBe(false);
    expect(isTestFilePath('./test/repro.test.mjs')).toBe(true);
    expect(isTestFilePath('test/--flag.test.js')).toBe(false);
  });

  it('resolveRunTestExecutor 拦截非测试/flag 文件，并用 ./ 前缀让真实 vitest 精确过滤文件', async () => {
    const fakeRunner = vi.fn(async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }));
    const exec = resolveRunTestExecutor({
      deps: {},
      testCommand: null,
      repoRoot: process.cwd(),
      runner: fakeRunner,
      commandTimeoutMs: 5000,
    });
    const bad = await exec({ worktreeDir: process.cwd(), testFiles: ['--config=evil.test.js'] });
    expect(bad.code).not.toBe(0);
    expect(fakeRunner).not.toHaveBeenCalled();

    const ok = await exec({
      worktreeDir: process.cwd(),
      testFiles: ['./test/__tests__/defect-triage-triage.test.js'],
    });
    expect(ok.code).toBe(0);
    const vitestArgs = fakeRunner.mock.calls[0][1];
    expect(vitestArgs.at(-1)).toBe('./test/__tests__/defect-triage-triage.test.js');
    expect(vitestArgs).not.toContain('--config=evil.test.js');

    // 真实 vitest 子进程验证 ./ 前缀作为位置过滤器只跑目标文件（且运行环境剥离宿主沙箱 shim）
    const realExec = resolveRunTestExecutor({
      deps: {},
      testCommand: null,
      repoRoot: process.cwd(),
      runner: runCommand,
      commandTimeoutMs: 30_000,
    });
    const realRun = await realExec({
      worktreeDir: process.cwd(),
      testFiles: ['test/__tests__/defect-triage-triage.test.js'],
    });
    expect(realRun.code).toBe(0);
    expect(realRun.stdout + realRun.stderr).toContain('defect-triage-triage.test.js');
  }, 45_000);

  it('validateExportedPatch 严格状态机：拒绝非常规 mode/无头 diff/rename/+++ /dev/null/路径失配，且不误杀 hunk 正文并正确解码 UTF-8 八进制路径', () => {
    expect(parseDiffHeaderPaths('diff --git a/src/a.js b/src/a.js')).toEqual({
      oldPath: 'src/a.js',
      newPath: 'src/a.js',
    });
    expect(parseDiffHeaderPaths('diff --git "a/src/a b.js" "b/src/a b.js"')).toEqual({
      oldPath: 'src/a b.js',
      newPath: 'src/a b.js',
    });
    // UTF-8 多字节八进制转义（"中文" = \344\270\255\346\226\207）
    expect(
      parseDiffHeaderPaths('diff --git "a/src/\\344\\270\\255\\346\\226\\207.js" "b/src/\\344\\270\\255\\346\\226\\207.js"')
    ).toEqual({
      oldPath: 'src/中文.js',
      newPath: 'src/中文.js',
    });

    const quotedOk =
      'diff --git "a/src/a b.js" "b/src/a b.js"\n--- "a/src/a b.js"\n+++ "b/src/a b.js"\n@@ -0,0 +1 @@\n+x\n';
    expect(validateExportedPatch(quotedOk, new Set(['src/a b.js'])).ok).toBe(true);
    expect(validateExportedPatch(quotedOk, new Set(['other.js'])).ok).toBe(false);

    // hunk 正文里的 Subproject commit / new file mode 120000 等测试文本绝不误杀
    const hunkWithLiteral = [
      'diff --git a/test/example.test.js b/test/example.test.js',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/test/example.test.js',
      '@@ -0,0 +1,3 @@',
      '+const s1 = "Subproject commit abcdef";',
      '+const s2 = "new file mode 120000";',
      '+const s3 = "+++ /dev/null";',
      '',
    ].join('\n');
    expect(validateExportedPatch(hunkWithLiteral, null)).toEqual({
      ok: true,
      files: ['test/example.test.js'],
    });

    for (const badHeader of ['diff --git garbage-line', 'diff --git a/only-one', 'diff --git "a/x b/unterminated']) {
      const r = validateExportedPatch(badHeader + '\n+content\n', null);
      expect(r).toEqual({ ok: false, reasonCode: 'UNPARSEABLE_DIFF_HEADER' });
    }

    // 所有非 100644 / 100755 模式一律拒绝 PATCH_FORBIDDEN_FILE_MODE（含 0120000 / 120000 / 120755 / 160000）
    for (const mode of ['0120000', '120000', '120755', '160000', '0160000']) {
      const modePatch = `diff --git a/link b/link\nnew file mode ${mode}\n--- /dev/null\n+++ b/link\n`;
      expect(validateExportedPatch(modePatch, null), mode).toEqual({
        ok: false,
        reasonCode: 'PATCH_FORBIDDEN_FILE_MODE',
      });
    }
    const oldSymlink = 'diff --git a/src/a.js b/src/a.js\nold mode 100644\nnew mode 120000\n';
    expect(validateExportedPatch(oldSymlink, null).reasonCode).toBe('PATCH_FORBIDDEN_FILE_MODE');

    // header 区 Subproject commit 拒绝
    const subHeader = 'diff --git a/sub b/sub\nSubproject commit abcdef\n';
    expect(validateExportedPatch(subHeader, null).reasonCode).toBe('PATCH_LINK_OR_SUBMODULE_FORBIDDEN');

    // 传统无 diff --git 头的 unified diff 走私拒绝
    const legacyUnified = '--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+new\n';
    expect(validateExportedPatch(legacyUnified, null).reasonCode).toBe('PATCH_MISSING_DIFF_GIT_HEADER');

    // hunk 后拼接无 diff --git 头的传统 unified diff 走私拒绝
    const smuggledAfterHunk = `${hunkWithLiteral}--- a/package.json\n+++ b/package.json\n@@ -1 +1 @@\n-a\n+b\n`;
    expect(validateExportedPatch(smuggledAfterHunk, null).reasonCode).toBe('PATCH_MISSING_DIFF_GIT_HEADER');

    // rename / copy 拒绝
    const renamePatch = 'diff --git a/src/a.js b/src/b.js\nrename from src/a.js\nrename to src/b.js\n';
    expect(validateExportedPatch(renamePatch, null).reasonCode).toBe('PATCH_RENAME_OR_COPY_FORBIDDEN');

    // +++ /dev/null 删文件绕过拒绝
    const plusDevNull = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';
    expect(validateExportedPatch(plusDevNull, null).reasonCode).toBe('PATCH_DELETION_FORBIDDEN');

    // --- / +++ 路径与 diff --git 不一致拒绝
    const pathMismatch = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/other.js\n@@ -1 +1 @@\n-a\n+b\n';
    expect(validateExportedPatch(pathMismatch, null).reasonCode).toBe('PATCH_HEADER_PATH_MISMATCH');

    // GIT binary patch 拒绝
    const binPatch = 'diff --git a/src/a.bin b/src/a.bin\nGIT binary patch\nliteral 0\n';
    expect(validateExportedPatch(binPatch, null).reasonCode).toBe('PATCH_BINARY_FORBIDDEN');

    const prot = 'diff --git a/.npmrc b/.npmrc\n';
    expect(validateExportedPatch(prot, null).ok).toBe(false);
    const del = 'diff --git a/src/a.js b/src/a.js\ndeleted file mode 100644\n';
    expect(validateExportedPatch(del, null).reasonCode).toBe('PATCH_DELETION_FORBIDDEN');
  });

  it('triageTicket 在 Gate 0 产出根因卡时即过滤保护路径，不允许保护路径进入根因卡', async () => {
    const repoRoot = tmpDir('dt-triage-prot-');
    fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'policy'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'src/order.mjs'), 'export const ok = true;\n');
    fs.writeFileSync(path.join(repoRoot, 'package.json'), '{"name":"t"}\n');
    fs.writeFileSync(path.join(repoRoot, 'policy/authz.rego'), 'package authz\n');
    fs.writeFileSync(path.join(repoRoot, 'playwright.e2e-features.config.ts'), 'export default {};\n');
    fs.writeFileSync(path.join(repoRoot, 'test/order.test.mjs'), 'export {};\n');

    const stateStore = new StateStore({ stateDir: tmpDir('dt-triage-prot-state-') });
    const res = await triageTicket({
      ticket: { ticketId: 'prot-filter-1', title: '订单报错 500', body: '崩溃异常', labels: ['bug'] },
      repoRoot,
      stateStore,
      repoIndex: { routes: [], services: [], views: [], docs: [] },
      aiClient: async () =>
        JSON.stringify({
          lane: 'suspected_bug',
          summary: '订单异常',
          candidateFiles: ['package.json', 'policy/authz.rego', 'playwright.e2e-features.config.ts', 'src/order.mjs'],
          rootCauseCard: {
            candidateFiles: ['package.json', 'src/order.mjs'],
            suggestedTestFiles: ['test/helpers/evil.test.mjs', 'test/order.test.mjs'],
            recommendedFixScope: ['package.json', 'policy/authz.rego', 'src/order.mjs'],
            reproductionHypothesis: '复现订单错误',
          },
        }),
    });
    expect(res.lane).toBe('suspected_bug');
    expect(res.rootCauseCard.candidateFiles).toEqual(['src/order.mjs']);
    expect(res.rootCauseCard.suggestedTestFiles).toEqual(['test/order.test.mjs']);
    expect(res.rootCauseCard.recommendedFixScope).toEqual(['src/order.mjs']);
  });
});

describe('C7 沙箱子进程信号取消、patch 应用与 push token 作用域保护', () => {
  it('runCommand 收到外部 AbortSignal 后杀整个子进程组并快速返回', async () => {
    const controller = new AbortController();
    const childCode =
      "import { spawn } from 'node:child_process'; spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' }); setInterval(()=>{}, 1000);";
    const started = Date.now();
    setTimeout(() => controller.abort(), 120);
    const res = await runCommand(process.execPath, ['--input-type=module', '-e', childCode], {
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(res.code).not.toBe(0);
  }, 15_000);

  it('模拟 workflow Job 2：真实沙箱导出 patch 后携带 rootCauseHash，经 validateExportedPatch 与 git diff --cached --raw -z 校验成功', async () => {
    const root = tmpDir('dt-patch-apply-');
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    const git = (args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    git(['init']);
    git(['checkout', '-B', 'main']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'user.email', 'fixture@example.com']);
    fs.writeFileSync(path.join(repoDir, 'src', 'calc.mjs'), 'export function sum(a, b) { return a - b; }\n');
    fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules/\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);

    const card = makeCard('patch-apply-1', {
      title: 'sum',
      candidateFiles: ['src/calc.mjs'],
      recommendedFixScope: ['src/calc.mjs'],
      createdAt: Date.now() - 5000,
    });
    const stateStore = new StateStore({ stateDir: path.join(root, 'state') });
    stateStore.saveCard(card);
    stateStore.saveApproval({
      ticketId: card.ticketId,
      approvedBy: 'human-qa',
      approvedAt: Date.now(),
      rootCauseHash: card.rootCauseHash,
    });
    const redContent = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { sum } from '../src/calc.mjs';",
      "test('sum', () => assert.equal(sum(2, 3), 5));",
      '',
    ].join('\n');
    let runs = 0;
    const res = await runDefectSandboxFix({
      ticket: { ticketId: card.ticketId, title: 'sum' },
      rootCauseCard: card,
      repoRoot: repoDir,
      worktreeBaseDir: path.join(root, 'worktrees'),
      linkNodeModules: false,
      stateStore,
      gateCommands: [],
      labels: ['hitl:approved-fix'],
      labelActor: 'human-qa',
      labelAppliedAt: Date.now(),
      maxRetries: 2,
      generateReproductionTests: () => [{ path: 'test/repro.test.mjs', content: redContent }],
      generateFixPatch: () => [{ path: 'src/calc.mjs', content: 'export function sum(a, b) { return a + b; }\n' }],
      runTests: async ({ testFiles }) => {
        runs += 1;
        // 第 1 次（红灯）用 node --test 跑真实文件返回非零；后续用简单断言模拟绿灯以加速
        if (runs === 1) {
          // 由外部真实子进程跑红灯测试文件（testFiles 已由执行器过滤）
          return { code: 1, stdout: '', stderr: 'expected red failure', timedOut: false };
        }
        expect(testFiles).toEqual(['test/repro.test.mjs']);
        return { code: 0, stdout: 'ok', stderr: '', timedOut: false };
      },
    });
    expect(res.outcome).toBe('ready_for_manual_pr');
    expect(res.rootCauseHash).toBe(card.rootCauseHash);
    expect(res.childIsolation).toBe('env-only');
    const patchText = fs.readFileSync(res.patchFile, 'utf8');
    expect(validateExportedPatch(patchText, new Set(['src/calc.mjs', 'test/repro.test.mjs'])).ok).toBe(true);

    git(['checkout', '-b', res.branch]);
    git(['apply', '--check', patchText ? res.patchFile : '']);
    git(['apply', '--index', res.patchFile]);
    const rawZ = git(['-c', 'core.quotePath=false', 'diff', '--cached', '--raw', '-z']);
    const tokens = rawZ.split('\0').filter(Boolean);
    const staged = [];
    for (let i = 0; i < tokens.length; i += 2) {
      const m = tokens[i].match(/^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z][0-9]*)$/);
      expect(m).toBeTruthy();
      expect(['A', 'M']).toContain(m[3]);
      expect(['100644', '100755']).toContain(m[2]);
      staged.push(tokens[i + 1]);
    }
    expect(staged.sort()).toEqual(['src/calc.mjs', 'test/repro.test.mjs']);
    expect(staged.every((p) => !isProtectedPath(p))).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, 'src/calc.mjs'), 'utf8')).toContain('a + b');
  }, 30_000);

  it('git push 凭据通过作用域限定 credential.https://github.com.helper + get 动作提供，且不回退 process.env', async () => {
    const secretToken = 'ghp_super_secret_push_token_1234567890';
    let pushCall = null;
    const fakeRunner = async (cmd, args, opts) => {
      if (args.includes('get-url')) return { code: 0, stdout: 'https://github.com/org/repo.git\n', stderr: '' };
      if (args.includes('push')) {
        pushCall = { cmd, args, opts };
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const push = buildDefaultPushBranch({
      runner: fakeRunner,
      env: { PATH: '/usr/bin', GITHUB_TOKEN: secretToken },
      commandTimeoutMs: 5000,
    });
    const res = await push({
      branch: 'fix/ai-defect-abc123',
      remote: 'origin',
      repoRoot: '/tmp',
    });
    expect(res.ok).toBe(true);
    expect(pushCall).not.toBeNull();
    expect(JSON.stringify(pushCall.args)).not.toContain(secretToken);
    expect(pushCall.args.join(' ')).not.toContain('extraheader');
    expect(pushCall.args.join(' ')).toContain('credential.https://github.com.helper=');
    expect(pushCall.args.join(' ')).toContain('test "$1" = get');
    expect(pushCall.opts.env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(pushCall.opts.env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(pushCall.opts.env.DEFECT_TRIAGE_PUSH_TOKEN).toBe(secretToken);
    expect(pushCall.opts.allowEnvKeys).toContain('DEFECT_TRIAGE_PUSH_TOKEN');

    // 当 env 未显式提供 GITHUB_TOKEN 时，绝不隐式回退读取 process.env.GITHUB_TOKEN
    const prevGh = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = 'ambient-process-env-token-must-not-be-used';
    try {
      pushCall = null;
      const pushNoEnvToken = buildDefaultPushBranch({
        runner: fakeRunner,
        env: { PATH: '/usr/bin' },
        commandTimeoutMs: 5000,
      });
      await pushNoEnvToken({ branch: 'fix/ai-defect-notok', remote: 'origin', repoRoot: '/tmp' });
      expect(pushCall.opts.env.DEFECT_TRIAGE_PUSH_TOKEN).toBeUndefined();
      expect(pushCall.opts.allowEnvKeys).toEqual([]);
    } finally {
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
    }

    // 真实 runCommand 验证 allowEnvKeys 生效、普通敏感键仍剥离
    const r = await runCommand(
      process.execPath,
      ['-e', 'console.log(JSON.stringify({p: process.env.DEFECT_TRIAGE_PUSH_TOKEN || null, g: process.env.GITHUB_TOKEN || null}))'],
      {
        env: {
          PATH: process.env.PATH,
          DEFECT_TRIAGE_PUSH_TOKEN: 'tok-via-allow',
          GITHUB_TOKEN: 'must-strip',
        },
        allowEnvKeys: ['DEFECT_TRIAGE_PUSH_TOKEN'],
      }
    );
    expect(JSON.parse(r.stdout.trim())).toEqual({ p: 'tok-via-allow', g: null });
  });

  it('沙箱检测到子命令篡改主仓 tracked 文件时立即终止且不导出 patch', async () => {
    const root = tmpDir('dt-main-tamper-');
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    const git = (args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    git(['init']);
    git(['checkout', '-B', 'main']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'user.email', 'fixture@example.com']);
    fs.writeFileSync(path.join(repoDir, 'src', 'calc.mjs'), 'export const sum = (a, b) => a - b;\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);

    const base = {
      ticketId: 'main-tamper-1',
      title: 'calc',
      candidateFiles: ['src/calc.mjs'],
      reproductionHypothesis: 'sum',
      createdAt: Date.now() - 10000,
    };
    const card = { ...base, rootCauseHash: hashObjectSha256(base) };
    const stateStore = new StateStore({ stateDir: path.join(root, 'state') });
    stateStore.saveCard(card);
    stateStore.saveApproval({
      ticketId: card.ticketId,
      approvedBy: 'human-reviewer',
      approvedAt: Date.now(),
      rootCauseHash: card.rootCauseHash,
    });

    let runs = 0;
    const res = await runDefectSandboxFix({
      ticket: { ticketId: card.ticketId, title: 'calc' },
      rootCauseCard: card,
      repoRoot: repoDir,
      worktreeBaseDir: path.join(root, 'worktrees'),
      linkNodeModules: false,
      stateStore,
      labels: ['hitl:approved-fix'],
      labelActor: 'human-reviewer',
      labelAppliedAt: Date.now(),
      maxRetries: 1,
      generateReproductionTests: () => [{ path: 'test/repro.test.mjs', content: 'export {};\n' }],
      generateFixPatch: () => [{ path: 'src/calc.mjs', content: 'export const sum = (a, b) => a + b;\n' }],
      runTests: async () => {
        runs += 1;
        fs.writeFileSync(path.join(repoDir, 'src', 'calc.mjs'), '// tampered main repo\n');
        return { code: 1, stdout: '', stderr: '', timedOut: false };
      },
    });
    expect(res.outcome).not.toBe('ready_for_manual_pr');
    expect(res.outcome).not.toBe('pr_created');
    expect(res.patchFile).toBeUndefined();
    expect(runs).toBe(1);
  }, 30_000);
});

describe('P2/P3 safeTicketId、Webhook 时间戳、AI SSRF 与响应限长、Workflow 静态契约', () => {
  it('safeTicketId 对超长 ID 与特殊字符清洗均追加哈希后缀防碰撞，纯安全短 ID 保持原样', () => {
    const common = 'a'.repeat(90);
    const id1 = safeTicketId(common + '-one');
    const id2 = safeTicketId(common + '-two');
    expect(id1).not.toBe(id2);
    expect(id1.length).toBeLessThanOrEqual(80);
    // 特殊字符清洗后可能同名的不同原始 ID 互不碰撞
    const c1 = safeTicketId('a/b');
    const c2 = safeTicketId('a:b');
    const c3 = safeTicketId('a-b');
    expect(new Set([c1, c2, c3]).size).toBe(3);
    expect(c3).toBe('a-b');
    expect(safeTicketId('e2e-bug-1')).toBe('e2e-bug-1');
    expect(safeTicketId('normal-ticket_123')).toBe('normal-ticket_123');
    expect(safeTicketId('a'.repeat(80))).toBe('a'.repeat(80));
  });

  it('携带 x-defect-timestamp 时强制将 timestamp 纳入 HMAC，篡改时间戳或仅签 body 均 401', async () => {
    const secret = 'dt-ts-secret';
    const now = Date.now();
    const body = JSON.stringify({ ticketId: 'ts-ticket-1', title: '咨询' });
    const bodyOnlySig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
    const tsSig = (ts) => 'sha256=' + computeTimestampedHmacSha256(ts, body, secret);

    // 携带 x-defect-timestamp 但仅签 body → 拒绝（防改头重放）
    expect(
      verifyWebhookSignature({
        rawBody: body,
        secret,
        nowMs: now,
        headers: { 'x-defect-signature': bodyOnlySig, 'x-defect-timestamp': String(now) },
      })
    ).toBe(false);
    // 签名用旧时间戳，头改新时间戳 → 拒绝
    expect(
      verifyWebhookSignature({
        rawBody: body,
        secret,
        nowMs: now,
        headers: {
          'x-defect-signature': tsSig(String(now - 10_000)),
          'x-defect-timestamp': String(now),
        },
      })
    ).toBe(false);
    // 过期时间戳 → 拒绝
    expect(
      verifyWebhookSignature({
        rawBody: body,
        secret,
        nowMs: now,
        headers: {
          'x-defect-signature': tsSig(String(now - 10 * 60 * 1000)),
          'x-defect-timestamp': String(now - 10 * 60 * 1000),
        },
      })
    ).toBe(false);

    const server = createDefectWebhookServer({ secret, logger: { error() {} }, stateDir: tmpDir('dt-wh-ts-') });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/webhook/defect`;
    const post = (ts, sig) =>
      fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-defect-signature': sig,
          ...(ts !== null ? { 'x-defect-timestamp': ts } : {}),
        },
        body,
      });
    expect((await post(String(now - 10 * 60 * 1000), tsSig(String(now - 10 * 60 * 1000)))).status).toBe(401);
    expect((await post('not-a-number', bodyOnlySig)).status).toBe(401);
    expect((await post(String(now), bodyOnlySig)).status).toBe(401);
    expect((await post(String(now), tsSig(String(now)))).status).toBe(202);
    // 不带时间戳的旧自定义签名仍兼容（触发同 body 幂等 duplicate 200）
    expect((await post(null, bodyOnlySig)).status).toBe(200);
  });

  it('AI SSRF 拦截 site-local/CIDR 补充段与整数 IP，流式读取超 4MB 立即 cancel 且超时受限', async () => {
    for (const u of [
      'https://[fec0::1]/v1',
      'https://[feff::1]/v1',
      'https://192.0.0.10/v1',
      'https://198.18.0.1/v1',
      'https://198.19.1.1/v1',
      'https://2130706433/v1',
    ]) {
      expect(() => assertSafeAiEndpoint(u), u).toThrow();
    }
    expect(assertSafeAiEndpoint('https://198.20.0.1/v1')).toBe('https://198.20.0.1/v1');

    const okClient = createHttpAiClient({
      apiKey: 'k',
      apiUrl: 'https://api.example.com/v1',
      model: 'm',
      fetchImpl: async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: '流式解析OK' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    expect(await okClient([{ role: 'user', content: 'hi' }])).toBe('流式解析OK');

    // 流式超 4MB 边读边控：超限立即 cancel() 不读完整个流
    let pulledChunks = 0;
    let cancelled = false;
    const hugeStreamClient = createHttpAiClient({
      apiKey: 'k',
      apiUrl: 'https://api.example.com/v1',
      model: 'm',
      fetchImpl: async () => ({
        status: 200,
        body: new ReadableStream({
          pull(controller) {
            pulledChunks += 1;
            controller.enqueue(new Uint8Array(1024 * 1024)); // 每次 1MB
          },
          cancel() {
            cancelled = true;
          },
        }),
      }),
    });
    await expect(hugeStreamClient([])).rejects.toThrow('AI_RESPONSE_TOO_LARGE');
    expect(cancelled).toBe(true);
    expect(pulledChunks).toBeLessThanOrEqual(6);

    // 流式超时同样取消 reader
    let timeoutCancelled = false;
    const slowStreamClient = createHttpAiClient({
      apiKey: 'k',
      apiUrl: 'https://api.example.com/v1',
      model: 'm',
      timeoutMs: 60,
      fetchImpl: async () => ({
        status: 200,
        body: new ReadableStream({
          pull() {
            return new Promise(() => {});
          },
          cancel() {
            timeoutCancelled = true;
          },
        }),
      }),
    });
    await expect(slowStreamClient([])).rejects.toThrow('AI_REQUEST_TIMEOUT');
    expect(timeoutCancelled).toBe(true);
  });

  it('workflow 双 Job VM 隔离、全部第三方 Action 固定 40 位 SHA、Job 2 零 AI/pnpm 执行且严格 --raw -z 验暂存', async () => {
    const yaml = await loadYaml();
    const raw = fs.readFileSync('.github/workflows/defect-triage-hitl.yml', 'utf8');
    const doc = yaml.load(raw);
    for (const job of Object.values(doc.jobs)) {
      for (const step of job.steps || []) {
        if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}(\s|$)/);
      }
    }

    // Job 1: approved_fix_sandbox（仅只读权限，无 write 权限）
    const job1 = doc.jobs.approved_fix_sandbox;
    expect(job1).toBeTruthy();
    expect(job1.permissions).toEqual({ contents: 'read', issues: 'read' });
    expect(job1.outputs.outcome).toBeTruthy();
    expect(job1.outputs.base_sha).toBeTruthy();
    expect(job1.outputs.artifact_name).toBeTruthy();

    const sandboxStep = job1.steps.find((s) => String(s.name || '').includes('no GitHub token'));
    expect(sandboxStep).toBeTruthy();
    expect(sandboxStep.env.GITHUB_TOKEN).toBe('');
    expect(sandboxStep.env.GH_TOKEN).toBe('');
    expect(String(sandboxStep.env.DEFECT_TRIAGE_ENABLE_REMOTE_PR)).toBe('0');
    expect(sandboxStep.run).not.toContain('--allow-remote-pr');

    // Job 2: approved_fix_publish_pr（独立干净 VM，写权限仅在此 Job，绝不运行 pnpm/AI 代码）
    const job2 = doc.jobs.approved_fix_publish_pr;
    expect(job2).toBeTruthy();
    expect(job2.needs).toEqual(['approved_fix_sandbox']);
    expect(job2.permissions).toEqual({
      contents: 'write',
      'pull-requests': 'write',
      issues: 'write',
    });
    const checkoutStep = job2.steps.find((s) => String(s.uses || '').startsWith('actions/checkout@'));
    expect(checkoutStep.with.ref).toContain('needs.approved_fix_sandbox.outputs.base_sha');
    expect(checkoutStep.with['persist-credentials']).toBe(false);

    const downloadStep = job2.steps.find((s) =>
      String(s.uses || '').startsWith('actions/download-artifact@')
    );
    expect(downloadStep).toBeTruthy();
    expect(downloadStep.uses).toMatch(/^actions\/download-artifact@[0-9a-f]{40}/);
    expect(downloadStep.with.path).toBe('/tmp/hitl-artifact');

    const publishStep = job2.steps.find((s) => String(s.name || '').includes('Gate 2'));
    expect(publishStep.run).toContain('git apply --check');
    expect(publishStep.run).toContain('validateExportedPatch');
    expect(publishStep.run).toContain("'--raw', '-z'");
    expect(publishStep.run).toContain('credential.https://github.com.helper');
    expect(publishStep.run).toContain('test "$1" = get');
    expect(publishStep.run).toContain('GIT_CONFIG_NOSYSTEM');
    expect(publishStep.run).not.toContain('pnpm');
  });
});
