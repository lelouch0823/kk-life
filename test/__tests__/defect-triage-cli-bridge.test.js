// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StateStore, hashObjectSha256 } from '../../tools/defect-triage/state-store.mjs';
import { parseCliArgs, main } from '../../tools/defect-triage/cli.mjs';
import {
  encodeCardComment,
  decodeCardFromCommentBody,
  extractApprovalLabelAuditFromTimeline,
  createGithubPullRequestViaApi,
  githubApiRequest,
  fetchLatestRootCauseCardFromIssue,
} from '../../tools/defect-triage/github-bridge.mjs';

const tempDirs = [];

function tempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-cli-test-'));
  tempDirs.push(d);
  return d;
}

async function loadYamlModule() {
  // 从 pnpm 虚拟存储定位已安装的 js-yaml（不依赖根 node_modules 是否 hoist、不写死版本号）
  const pnpmDir = path.resolve(process.cwd(), 'node_modules/.pnpm');
  const candidates = fs
    .readdirSync(pnpmDir)
    .filter((name) => name.startsWith('js-yaml@'))
    .sort()
    .reverse();
  for (const dir of candidates) {
    const entry = path.resolve(pnpmDir, dir, 'node_modules/js-yaml/index.js');
    if (fs.existsSync(entry)) {
      const mod = await import(entry);
      return mod.default || mod;
    }
  }
  throw new Error('js-yaml not found in node_modules/.pnpm');
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function captureIo() {
  const out = [];
  const err = [];
  return {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    lastJson: () => JSON.parse(out.join('')),
    text: () => out.join(''),
    errText: () => err.join(''),
  };
}

describe('CLI argument parser and commands against temporary stateDir', () => {
  it('parses kebab-case options and = assignments correctly', () => {
    const r = parseCliArgs([
      'fix',
      '--ticket-id',
      't-1',
      '--label-actor=alice',
      '--allow-remote-pr',
    ]);
    expect(r.command).toBe('fix');
    expect(r.options.ticketId).toBe('t-1');
    expect(r.options.labelActor).toBe('alice');
    expect(r.options.allowRemotePr).toBe(true);
  });

  it('runs triage -> status -> approve -> status gate-ready flow via CLI main with injected IO', async () => {
    const stateDir = tempDir();
    const io = captureIo();

    // 未配置 AI 也走启发式分诊
    const code1 = await main(
      [
        'triage',
        '--ticket-id',
        'cli-bug-1',
        '--title',
        '订单导出报错 500',
        '--body',
        '导出订单时报错 500，无法导出',
        '--labels',
        'bug',
        '--state-dir',
        stateDir,
        '--repo-root',
        process.cwd(),
      ],
      { env: {}, stdout: io.stdout, stderr: io.stderr }
    );
    expect(code1).toBe(0);
    const triageRes = io.lastJson();
    expect(triageRes.lane).toBe('suspected_bug');
    expect(triageRes.status).toBe('awaiting_gate1_approval');

    // 未审批时 status 显示未通过 Gate 1
    const ioBefore = captureIo();
    await main(['status', '--ticket-id', 'cli-bug-1', '--state-dir', stateDir], {
      stdout: ioBefore.stdout,
      stderr: ioBefore.stderr,
    });
    expect(ioBefore.lastJson().gate.approved).toBe(false);

    // bot 审批被拒绝（exit 1）
    const ioBot = captureIo();
    const botCode = await main(
      [
        'approve',
        '--ticket-id',
        'cli-bug-1',
        '--by',
        'github-actions[bot]',
        '--state-dir',
        stateDir,
      ],
      { stdout: ioBot.stdout, stderr: ioBot.stderr }
    );
    expect(botCode).toBe(1);

    // 人工审批成功（exit 0），状态查询通过 Gate 1
    const ioApprove = captureIo();
    const apCode = await main(
      ['approve', '--ticket-id', 'cli-bug-1', '--by', '王工', '--state-dir', stateDir],
      { stdout: ioApprove.stdout, stderr: ioApprove.stderr }
    );
    expect(apCode).toBe(0);

    const ioAfter = captureIo();
    await main(['status', '--ticket-id', 'cli-bug-1', '--state-dir', stateDir], {
      stdout: ioAfter.stdout,
      stderr: ioAfter.stderr,
    });
    expect(ioAfter.lastJson().gate.approved).toBe(true);

    // fix 未通过 Gate 1 退出码 2（用另一个未审批工单验证，或删掉审批后验证）
    const store = new StateStore({ stateDir });
    fs.rmSync(path.join(stateDir, 'approvals', 'cli-bug-1.json'), { force: true });
    const ioFix = captureIo();
    const fixCode = await main(['fix', '--ticket-id', 'cli-bug-1', '--state-dir', stateDir], {
      env: {},
      stdout: ioFix.stdout,
      stderr: ioFix.stderr,
      generateReproductionTests: () => [],
      generateFixPatch: () => [],
    });
    expect(fixCode).toBe(2); // blocked_gate1 -> exit 2（Gate 1 拦截优先于生成器执行）
    expect(ioFix.lastJson().outcome).toBe('blocked_gate1');
    void store;
  });

  it('serve command fails closed without secret and starts with secret returning closeable server handle', async () => {
    const stateDir = tempDir();
    const ioErr = captureIo();
    const failCode = await main(['serve', '--state-dir', stateDir, '--port', '0'], {
      env: {},
      stdout: ioErr.stdout,
      stderr: ioErr.stderr,
    });
    expect(failCode).toBe(1);

    const ioOk = captureIo();
    const handle = await main(['serve', '--state-dir', stateDir, '--port', '0'], {
      env: { DEFECT_TRIAGE_WEBHOOK_SECRET: 'test-serve-secret-123456' },
      stdout: ioOk.stdout,
      stderr: ioErr.stderr,
      returnHandle: true,
      onTicket: async (ticket) => ({ handled: ticket.ticketId }),
    });
    expect(handle.code).toBe(0);
    expect(handle.server).toBeDefined();
    const addr = handle.server.address();
    expect(addr.port).toBeGreaterThan(0);

    // 发一条带合法签名的请求验证 CLI serve 装配完整链路
    const crypto = await import('node:crypto');
    const body = JSON.stringify({ ticketId: 'srv-t-1', title: '测试', text: '咨询如何操作' });
    const sig =
      'sha256=' +
      crypto.createHmac('sha256', 'test-serve-secret-123456').update(body).digest('hex');
    const res = await fetch(`http://127.0.0.1:${addr.port}/webhook/defect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig },
      body,
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.result.handled).toBe('srv-t-1');
    await new Promise((resolve) => handle.server.close(resolve));
  });
});

describe('GitHub bridge API, provenance persistence and merge lockout', () => {
  it('encodes and decodes root cause card inside Issue comment HTML markers round-trip', () => {
    const card = { ticketId: 'gh-org-repo-9', rootCauseHash: 'a'.repeat(64), title: '根因测试' };
    const comment = encodeCardComment(card);
    expect(comment).toContain('hitl:approved-fix');
    expect(decodeCardFromCommentBody(comment)).toEqual(card);
    expect(decodeCardFromCommentBody('前面普通文字\n' + comment)).toBeNull();
    expect(decodeCardFromCommentBody('没有标记的评论')).toBeNull();
  });

  it('extracts latest labeled event actor from timeline and invalidates when later unlabeled', () => {
    const events = [
      {
        event: 'labeled',
        label: { name: 'hitl:approved-fix' },
        actor: { login: 'alice' },
        created_at: '2026-12-31T02:00:00Z',
      },
      {
        event: 'labeled',
        label: { name: 'bug' },
        actor: { login: 'bob' },
        created_at: '2026-12-31T02:05:00Z',
      },
    ];
    const audit = extractApprovalLabelAuditFromTimeline(events);
    expect(audit.labelActor).toBe('alice');
    expect(audit.labelAppliedAt).toBe('2026-12-31T02:00:00Z');

    // 后续被移除标签 → 返回 null，不沿用旧标签
    const withUnlabel = [
      ...events,
      {
        event: 'unlabeled',
        label: { name: 'hitl:approved-fix' },
        actor: { login: 'alice' },
        created_at: '2026-12-31T03:00:00Z',
      },
    ];
    expect(extractApprovalLabelAuditFromTimeline(withUnlabel)).toBeNull();
  });

  it('blocks any /merge or non-/repos API path before fetch, and creates PR strictly via POST /pulls', async () => {
    const fetchSpy = vi.fn();
    await expect(
      githubApiRequest({
        method: 'PUT',
        pathAndQuery: '/repos/org/repo/pulls/42/merge',
        token: 'tok',
        fetchImpl: fetchSpy,
      })
    ).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 测试不同参数形式的 merge 路径也不能绕过
    await expect(
      githubApiRequest({
        method: 'POST',
        pathAndQuery: '/repos/org/repo/pulls/42/merge?sha=abc',
        token: 'tok',
        fetchImpl: fetchSpy,
      })
    ).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 正常创建 PR：POST 到 /repos/org/repo/pulls
    const fetchPr = vi.fn(async (_url, init) => {
      expect(init.method).toBe('POST');
      expect(init.redirect).toBe('manual');
      expect(init.body).toContain('fix/ai-defect-abc');
      return new Response(
        JSON.stringify({ number: 42, html_url: 'https://github.com/org/repo/pull/42' }),
        {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }
      );
    });
    const pr = await createGithubPullRequestViaApi({
      repoFullName: 'org/repo',
      baseBranch: 'main',
      branchName: 'fix/ai-defect-abc',
      title: '修复缺陷',
      body: 'body',
      token: 'tok',
      fetchImpl: fetchPr,
    });
    expect(pr.prNumber).toBe(42);
    expect(pr.prUrl).toBe('https://github.com/org/repo/pull/42');
    expect(fetchPr.mock.calls[0][0]).toBe('https://api.github.com/repos/org/repo/pulls');
    expect(fetchPr.mock.calls[0][0]).not.toContain('merge');
  });

  it('fetches latest root cause card from issue comments API and skips malformed or tampered cards', async () => {
    const cardBase = {
      ticketId: 'gh-org-repo-1',
      title: 'C1',
      createdAt: Date.parse('2026-12-31T01:00:00Z'),
    };
    const card = { ...cardBase, rootCauseHash: hashObjectSha256(cardBase) };
    const botMeta = {
      user: { login: 'github-actions[bot]', type: 'Bot' },
      created_at: '2026-12-31T01:05:00Z',
      updated_at: '2026-12-31T01:05:00Z',
    };
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify([
            { id: 1, ...botMeta, body: encodeCardComment(card) },
            { id: 2, ...botMeta, body: '普通人工评论' },
            {
              id: 3,
              ...botMeta,
              body: encodeCardComment({ ticketId: 'other', broken: true }) + 'x',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const found = await fetchLatestRootCauseCardFromIssue({
      repoFullName: 'org/repo',
      issueNumber: 1,
      token: 'tok',
      fetchImpl,
    });
    expect(found.ticketId).toBe(card.ticketId); // 最后一条非卡片评论被跳过，回退到真正的根因卡
  });

  it('blocks URL-encoded merge (%6d%65%72%67%65), /merges branch-merge endpoint and non-GET/POST methods', async () => {
    const fetchSpy = vi.fn();
    const blockedPaths = [
      '/repos/org/repo/pulls/42/%6d%65%72%67%65',
      '/repos/org/repo/pulls/42/%4D%45%52%47%45',
      '/repos/org/repo/merges',
      '/repos/org/repo/pulls/42/merge?x=1',
      '/repos/org/repo/pulls/42/MERGE/',
      '/repos/org/repo/%2e%2e/pulls',
      '/repos/org/repo/pulls/42/%2fmerge',
      '/other/pulls',
    ];
    for (const pathAndQuery of blockedPaths) {
      await expect(
        githubApiRequest({ method: 'POST', pathAndQuery, token: 'tok', fetchImpl: fetchSpy })
      ).rejects.toThrow(/Blocked GitHub API path/);
    }
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      await expect(
        githubApiRequest({
          method,
          pathAndQuery: '/repos/org/repo/issues/1',
          token: 'tok',
          fetchImpl: fetchSpy,
        })
      ).rejects.toThrow(/Blocked GitHub API path/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // 正常 GET timeline 与 POST comments / pulls 路径仍放行
    const okFetch = vi.fn(async () => new Response('[]', { status: 200 }));
    await githubApiRequest({
      method: 'GET',
      pathAndQuery: '/repos/org/repo/issues/1/timeline?per_page=100',
      token: 'tok',
      fetchImpl: okFetch,
    });
    expect(okFetch).toHaveBeenCalledTimes(1);

    // PR head 分支强制 fix/ai-defect-* 白名单，防止把 main 等分支作为 head 或参数注入
    for (const badHead of ['main', '--foo', 'feature/other']) {
      await expect(
        createGithubPullRequestViaApi({
          repoFullName: 'org/repo',
          baseBranch: 'main',
          branchName: badHead,
          title: 't',
          token: 'tok',
          fetchImpl: fetchSpy,
        })
      ).rejects.toThrow(/Unsafe PR head branch/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('scans all tools/defect-triage/*.mjs source text for shell exec and PR merge calls', () => {
    const dir = path.resolve(process.cwd(), 'tools/defect-triage');
    const mjsFiles = fs.readdirSync(dir).filter((f) => f.endsWith('.mjs'));
    expect(mjsFiles.length).toBeGreaterThanOrEqual(10);
    for (const file of mjsFiles) {
      const code = fs.readFileSync(path.join(dir, file), 'utf8');
      expect(code, file).not.toContain('gh pr merge');
      expect(code, file).not.toMatch(/\bchild_process\.exec\s*\(/);
      expect(code, file).not.toMatch(/\bexecSync\s*\(/);
      expect(code, file).not.toMatch(/(?<![.\w])exec\s*\(/);
      expect(code, file).not.toMatch(/shell\s*:\s*true/);
      expect(code, file).not.toMatch(/\/pulls\/[^\s'"]*\/merge/i);
      expect(code, file).not.toMatch(/enablePullRequestAutoMerge|enable_auto_merge/i);
    }
  });
});

describe('GitHub Actions workflow static contract (.github/workflows/defect-triage-hitl.yml)', () => {
  it('parses as valid YAML, enforces label Gate 1 trigger, human audit recovery, no merge anywhere', async () => {
    const yaml = await loadYamlModule();
    const filePath = path.resolve(process.cwd(), '.github/workflows/defect-triage-hitl.yml');
    const raw = fs.readFileSync(filePath, 'utf8');

    // 源码与可执行脚本级硬断言：绝不包含合并指令（注释说明文字如 Never Auto-Merge 不误伤）
    expect(raw).not.toMatch(/gh\s+pr\s+merge/);
    expect(raw).not.toContain('/merge');

    const doc = yaml.load(raw);
    for (const job of Object.values(doc.jobs || {})) {
      for (const step of job.steps || []) {
        const runScript = String(step.run || '');
        expect(runScript).not.toMatch(/gh\s+pr\s+merge/i);
        expect(runScript).not.toContain('/merge');
        expect(runScript).not.toMatch(/--auto\b|enable_auto_merge|enablePullRequestAutoMerge/i);
        // 防 GitHub Actions 脚本注入：issue title/body/labels 等不可信字段绝不直接内插进 run 脚本
        expect(runScript).not.toMatch(/\$\{\{\s*github\.event\.(issue|label|comment|sender)\b/);
        expect(runScript).not.toMatch(/\$\{\{\s*github\.event\.inputs\./);
        // $EXTRA_ARGS 只允许固定常量赋值，不含用户输入
        for (const line of runScript.split('\n')) {
          if (line.includes('EXTRA_ARGS=')) {
            expect(line.trim()).toMatch(/^EXTRA_ARGS="(--allow-remote-pr)?"$/);
          }
        }
      }
    }
    expect(doc).toBeTruthy();
    expect(doc.jobs.triage).toBeTruthy();
    expect(doc.jobs.approved_fix_sandbox).toBeTruthy();
    expect(doc.jobs.approved_fix_publish_pr).toBeTruthy();

    // triage 只监听 opened / reopened 且只读仓库内容
    expect(doc.jobs.triage.if).toContain("action == 'opened'");
    expect(doc.jobs.triage.if).toContain("action == 'reopened'");
    expect(doc.jobs.triage.if).not.toContain("action == 'labeled'");
    expect(doc.jobs.triage.permissions.contents).toBe('read');

    // Job 1 (approved_fix_sandbox)：显式要求 hitl:approved-fix 标签 + 仅只读权限 + 产出最小 handoff 工件
    expect(doc.jobs.approved_fix_sandbox.if).toContain("label.name == 'hitl:approved-fix'");
    expect(doc.jobs.approved_fix_sandbox.concurrency['cancel-in-progress']).toBe(false);
    expect(doc.jobs.approved_fix_sandbox.permissions).toEqual({
      contents: 'read',
      issues: 'read',
    });

    const sandboxRuns = doc.jobs.approved_fix_sandbox.steps
      .map((s) => String(s.run || ''))
      .join('\n---\n');
    expect(sandboxRuns).toContain('cli.mjs github-context');
    expect(sandboxRuns).toContain('cli.mjs fix');
    expect(sandboxRuns).toContain('--label-actor');
    expect(sandboxRuns).toContain('--label-applied-at');

    // Job 2 (approved_fix_publish_pr)：独立干净 VM，依赖 Job 1，零 npm/pnpm 脚本执行
    expect(doc.jobs.approved_fix_publish_pr.needs).toEqual(['approved_fix_sandbox']);
    expect(doc.jobs.approved_fix_publish_pr.permissions).toEqual({
      contents: 'write',
      'pull-requests': 'write',
      issues: 'write',
    });
    const publishRuns = doc.jobs.approved_fix_publish_pr.steps
      .map((s) => String(s.run || ''))
      .join('\n---\n');
    expect(publishRuns).not.toContain('pnpm install');
    expect(publishRuns).toContain('validateExportedPatch');
    expect(publishRuns).toContain('diff');
    expect(publishRuns).toContain('--raw');
    expect(publishRuns).toContain('credential.https://github.com.helper');
    // GitHub Actions 真实打标审计由 timeline 提取，CLI 内还会二次 verifyGate1Approval
    expect(raw).toContain('DEFECT_TRIAGE_ENABLE_REMOTE_PR');
  });
});
