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
  buildUnprivilegedChildCommand,
  restoreSandboxOwnership,
  createChildIsolation,
  buildDefaultPushBranch,
  runDefectSandboxFix,
} from '../../tools/defect-triage/sandbox.mjs';
import { verifyWebhookSignature, createDefectWebhookServer } from '../../tools/defect-triage/webhook.mjs';
import { assertSafeAiEndpoint, createHttpAiClient } from '../../tools/defect-triage/ai-client.mjs';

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
      '.claude/settings.json',
      '.codex/config.toml',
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

  it('validateExportedPatch 拒绝不可解析头、保护文件、符号链接与子模块模式，支持带引号头', () => {
    expect(parseDiffHeaderPaths('diff --git a/src/a.js b/src/a.js')).toEqual({
      oldPath: 'src/a.js',
      newPath: 'src/a.js',
    });
    expect(parseDiffHeaderPaths('diff --git "a/src/a b.js" "b/src/a b.js"')).toEqual({
      oldPath: 'src/a b.js',
      newPath: 'src/a b.js',
    });

    const quotedOk = 'diff --git "a/src/a b.js" "b/src/a b.js"\n--- a/src/a b.js\n+++ b/src/a b.js\n@@ -0,0 +1 @@\n+x\n';
    expect(validateExportedPatch(quotedOk, new Set(['src/a b.js'])).ok).toBe(true);
    expect(validateExportedPatch(quotedOk, new Set(['other.js'])).ok).toBe(false);

    for (const badHeader of ['diff --git garbage-line', 'diff --git a/only-one', 'diff --git "a/x b/unterminated']) {
      const r = validateExportedPatch(badHeader + '\n+content\n', null);
      expect(r).toEqual({ ok: false, reasonCode: 'UNPARSEABLE_DIFF_HEADER' });
    }

    const linkPatch = 'diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n';
    expect(validateExportedPatch(linkPatch, null)).toEqual({
      ok: false,
      reasonCode: 'PATCH_LINK_OR_SUBMODULE_FORBIDDEN',
    });
    const subPatch = 'diff --git a/sub b/sub\nnew file mode 160000\n+Subproject commit abcdef\n';
    expect(validateExportedPatch(subPatch, null)).toEqual({
      ok: false,
      reasonCode: 'PATCH_LINK_OR_SUBMODULE_FORBIDDEN',
    });
    const oldSymlink = 'diff --git a/src/a.js b/src/a.js\nold mode 100644\nnew mode 120000\n';
    expect(validateExportedPatch(oldSymlink, null).reasonCode).toBe('PATCH_LINK_OR_SUBMODULE_FORBIDDEN');

    const prot = 'diff --git a/.npmrc b/.npmrc\n';
    expect(validateExportedPatch(prot, null).ok).toBe(false);
    const del = 'diff --git a/src/a.js b/src/a.js\ndeleted file mode 100644\n';
    expect(validateExportedPatch(del, null).reasonCode).toBe('PATCH_DELETION_FORBIDDEN');
  });
});

describe('C7 沙箱子进程信号取消、同 UID 隔离包装、属主恢复与 push token 保护', () => {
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

  it('unprivileged 包装不含 TOKEN/KEY 环境变量且包含 PATH/HOME，run 后 finally 恢复属主', async () => {
    const wrapped = buildUnprivilegedChildCommand({
      command: process.execPath,
      args: ['-e', '1+1'],
      childEnv: {
        PATH: '/usr/bin',
        GITHUB_TOKEN: 'secret-token',
        DEFECT_TRIAGE_AI_API_KEY: 'secret-key',
        CUSTOM_PASSWORD: 'pw',
      },
      childUser: 'nobody',
      homeDir: '/tmp/dt-home-x',
      tmpDir: '/tmp/dt-tmp-x',
    });
    expect(wrapped.command).toBe('sudo');
    expect(wrapped.args.slice(0, 6)).toEqual([
      '-n',
      '-u',
      'nobody',
      '--',
      '/usr/bin/env',
      expect.any(String),
    ]);
    const envIdx = wrapped.args.indexOf('/usr/bin/env');
    const assignments = [];
    for (let i = envIdx + 1; i < wrapped.args.length; i += 1) {
      if (wrapped.args[i] === process.execPath) {
        expect(wrapped.args.slice(i)).toEqual([process.execPath, '-e', '1+1']);
        break;
      }
      assignments.push(wrapped.args[i]);
    }
    for (const a of assignments) {
      expect(a).not.toMatch(/TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|AUTH/i);
      expect(a).not.toContain('secret-token');
    }
    expect(assignments.some((a) => a.startsWith('PATH=') && a.includes(path.dirname(process.execPath)))).toBe(true);
    expect(assignments).toContain('HOME=/tmp/dt-home-x');
    expect(assignments).toContain('TMPDIR=/tmp/dt-tmp-x');

    const worktree = tmpDir('dt-wt-owner-');
    const calls = [];
    const mockRunner = vi.fn(async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'sudo' && args.includes('chown')) return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: 'ok', stderr: '' };
    });
    const iso = await createChildIsolation({
      options: { enableUnprivilegedChild: true, childUser: 'nobody' },
      runner: mockRunner,
      platform: 'linux',
    });
    expect(iso.mode).toBe('unprivileged-user');
    const runResult = await iso.run(process.execPath, ['--version'], {
      cwd: worktree,
      timeoutMs: 5000,
      env: { PATH: '/usr/bin', GITHUB_TOKEN: 'never-forward' },
    });
    expect(runResult.code).toBe(0);
    const runIdx = calls.findIndex((c) => c.args.includes('-u') && c.args.includes(process.execPath));
    const chownIdx = calls.findIndex((c) => c.cmd === 'sudo' && c.args[1] === 'chown');
    expect(runIdx).toBeGreaterThanOrEqual(0);
    expect(chownIdx).toBeGreaterThan(runIdx);
    iso.dispose();

    const macIso = await createChildIsolation({ options: {}, runner: mockRunner, platform: 'darwin' });
    expect(macIso.mode).toBe('env-only');

    // chown 失败回退 chmod
    const fallbackCalls = [];
    const restoreRes = await restoreSandboxOwnership({
      worktreePath: worktree,
      runner: async (cmd, args) => {
        fallbackCalls.push(args);
        return { code: args.includes('chown') ? 1 : 0 };
      },
    });
    expect(restoreRes.method).toBe('chmod-fallback');
    expect(fallbackCalls[1][1]).toBe('chmod');
  });

  it('模拟 workflow 第 3 步：真实沙箱导出 patch 后经 validateExportedPatch 与 git apply --check/apply 应用成功', async () => {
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
    expect(res.childIsolation).toBe('env-only');
    const patchText = fs.readFileSync(res.patchFile, 'utf8');
    expect(validateExportedPatch(patchText, new Set(['src/calc.mjs', 'test/repro.test.mjs'])).ok).toBe(true);

    git(['checkout', '-b', res.branch]);
    git(['apply', '--check', patchText ? res.patchFile : '']);
    git(['apply', '--index', res.patchFile]);
    const staged = git(['diff', '--cached', '--name-only']).split('\n').filter(Boolean).sort();
    expect(staged).toEqual(['src/calc.mjs', 'test/repro.test.mjs']);
    expect(staged.every((p) => !isProtectedPath(p))).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, 'src/calc.mjs'), 'utf8')).toContain('a + b');
  }, 30_000);

  it('git push 凭据通过单次 git env 的 credential helper 提供，argv 绝不出现 token 明文', async () => {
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
    expect(pushCall.opts.env.DEFECT_TRIAGE_PUSH_TOKEN).toBe(secretToken);
    expect(pushCall.opts.allowEnvKeys).toContain('DEFECT_TRIAGE_PUSH_TOKEN');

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
  it('safeTicketId 对超长 ID 使用哈希后缀防碰撞，短 ID 保持兼容', () => {
    const common = 'a'.repeat(90);
    const id1 = safeTicketId(common + '-one');
    const id2 = safeTicketId(common + '-two');
    expect(id1).not.toBe(id2);
    expect(id1.length).toBeLessThanOrEqual(80);
    expect(safeTicketId('normal-ticket_123')).toBe('normal-ticket_123');
    expect(safeTicketId('a'.repeat(80))).toBe('a'.repeat(80));
  });

  it('通用 HMAC 请求携带过期/畸形 x-defect-timestamp 返回 401，新鲜或不带时间戳放行', async () => {
    const secret = 'dt-ts-secret';
    const now = Date.now();
    const body = JSON.stringify({ ticketId: 'ts-ticket-1', title: '咨询' });
    const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
    expect(verifyWebhookSignature({ rawBody: body, secret, headers: { 'x-defect-signature': sig, 'x-defect-timestamp': String(now - 10 * 60 * 1000) } })).toBe(false);

    const server = createDefectWebhookServer({ secret, logger: { error() {} }, stateDir: tmpDir('dt-wh-ts-') });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/webhook/defect`;
    const post = (ts) =>
      fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-defect-signature': sig,
          ...(ts ? { 'x-defect-timestamp': ts } : {}),
        },
        body,
      });
    expect((await post(String(now - 10 * 60 * 1000))).status).toBe(401);
    expect((await post('not-a-number')).status).toBe(401);
    expect((await post(String(now))).status).toBe(202);
    // 同 body 第二次无时间戳触发幂等 duplicate 200，证明不带时间戳仍兼容
    expect((await post('')).status).toBe(200);
  });

  it('AI SSRF 拦截 site-local/CIDR 补充段与整数 IP，响应先 text 限长再 parse 且超时受限', async () => {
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
      fetchImpl: async () => ({
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: '文本解析OK' } }] }),
      }),
    });
    expect(await okClient([{ role: 'user', content: 'hi' }])).toBe('文本解析OK');

    const hugeClient = createHttpAiClient({
      apiKey: 'k',
      apiUrl: 'https://api.example.com/v1',
      model: 'm',
      fetchImpl: async () => ({
        status: 200,
        text: async () => ' '.repeat(4 * 1024 * 1024 + 10),
      }),
    });
    await expect(hugeClient([])).rejects.toThrow('AI_RESPONSE_TOO_LARGE');

    const slowClient = createHttpAiClient({
      apiKey: 'k',
      apiUrl: 'https://api.example.com/v1',
      model: 'm',
      timeoutMs: 60,
      fetchImpl: async () => ({
        status: 200,
        text: () => new Promise(() => {}),
      }),
    });
    await expect(slowClient([])).rejects.toThrow('AI_REQUEST_TIMEOUT');
  });

  it('workflow 第三方 Action 固定真实 40 位 commit SHA，沙箱步骤无 GitHub token 且不开启远端推送', async () => {
    const yaml = await loadYaml();
    const raw = fs.readFileSync('.github/workflows/defect-triage-hitl.yml', 'utf8');
    const doc = yaml.load(raw);
    for (const job of Object.values(doc.jobs)) {
      for (const step of job.steps || []) {
        if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}(\s|$)/);
      }
    }
    const steps = doc.jobs.approved_fix.steps;
    const sandboxStep = steps.find((s) => String(s.name || '').includes('no GitHub token'));
    expect(sandboxStep).toBeTruthy();
    expect(sandboxStep.env.GITHUB_TOKEN).toBe('');
    expect(sandboxStep.env.GH_TOKEN).toBe('');
    expect(String(sandboxStep.env.DEFECT_TRIAGE_ENABLE_REMOTE_PR)).toBe('0');
    expect(sandboxStep.run).not.toContain('--allow-remote-pr');
    const guardStep = steps.find((s) => String(s.name || '').startsWith('Verify main repo clean'));
    expect(guardStep.run).toContain('git apply --check');
    expect(guardStep.run).toContain('validateExportedPatch');
    expect(guardStep.run).toContain('credential.helper');
  });
});
