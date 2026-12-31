// @vitest-environment node
/**
 * 安全回归：Gate 1 根因卡来源防伪/分页、Webhook 两阶段去重重投与信号取消、
 * 跨进程去重锁、重跑分诊保留审批、AI 超时预算与 SSRF 补充网段。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { StateStore, hashObjectSha256 } from '../../tools/defect-triage/state-store.mjs';
import {
  TICKET_STATUS,
  assertValidTicketStatus,
} from '../../tools/defect-triage/ticket-status.mjs';
import { buildGithubTicketId } from '../../tools/defect-triage/ticket-id.mjs';
import {
  encodeCardComment,
  fetchLatestRootCauseCardFromIssue,
  fetchIssueLabelsAndApprovalAudit,
} from '../../tools/defect-triage/github-bridge.mjs';
import {
  computeHmacSha256,
  createDefectWebhookServer,
} from '../../tools/defect-triage/webhook.mjs';
import { main } from '../../tools/defect-triage/cli.mjs';
import { recordLocalApproval, verifyGate1Approval } from '../../tools/defect-triage/hitl-gates.mjs';
import { triageTicket } from '../../tools/defect-triage/triage.mjs';
import { createHttpAiClient, assertSafeAiEndpoint } from '../../tools/defect-triage/ai-client.mjs';
import { createLlmSandboxGenerators } from '../../tools/defect-triage/llm-generators.mjs';

const tempDirs = [];
const servers = [];

function makeTempDir(prefix = 'dt-sec-gate-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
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

const T_CARD = Date.parse('2026-12-31T01:00:00Z');
const T_COMMENT = '2026-12-31T01:05:00Z';
const T_LABEL = '2026-12-31T02:00:00Z';
const BOT_META = {
  user: { login: 'github-actions[bot]', type: 'Bot' },
  created_at: T_COMMENT,
  updated_at: T_COMMENT,
};

function makeCard(ticketId, overrides = {}) {
  const base = {
    ticketId,
    title: '真实根因卡',
    summary: '真实根因假设',
    candidateFiles: [],
    callChain: [],
    reproductionHypothesis: '真实复现路径',
    riskLevel: 'medium',
    riskReasons: ['medium'],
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

describe('Gate 1 根因卡来源防伪与分页恢复', () => {
  it('忽略非受信 bot 伪造卡、ticketId 不符卡、已编辑评论与晚于打标的评论', async () => {
    const expectedId = buildGithubTicketId('org/repo', 1);
    const realCard = makeCard(expectedId);
    const forgedCard = makeCard(expectedId, { summary: '攻击者伪造根因' });

    // 1. 非 bot 作者即使排在最后且自哈希合法也被忽略，返回 Bot 真卡
    const mixed = [
      { id: 1, ...BOT_META, body: encodeCardComment(realCard) },
      {
        id: 2,
        user: { login: 'evil-outsider', type: 'User' },
        created_at: '2026-12-31T01:30:00Z',
        updated_at: '2026-12-31T01:30:00Z',
        body: encodeCardComment(forgedCard),
      },
      {
        id: 3,
        user: { login: 'evil-app[bot]', type: 'Bot' },
        created_at: '2026-12-31T01:31:00Z',
        updated_at: '2026-12-31T01:31:00Z',
        body: encodeCardComment(forgedCard),
      },
    ];
    const found1 = await fetchLatestRootCauseCardFromIssue({
      repoFullName: 'org/repo',
      issueNumber: 1,
      token: 'tok',
      fetchImpl: async () => jsonResponse(mixed),
      labelAppliedAt: T_LABEL,
    });
    expect(found1?.rootCauseHash).toBe(realCard.rootCauseHash);

    // 2. ticketId 属于其他 Issue 拒绝
    const wrongTicketCard = makeCard(buildGithubTicketId('org/repo', 2));
    const foundWrong = await fetchLatestRootCauseCardFromIssue({
      repoFullName: 'org/repo',
      issueNumber: 1,
      token: 'tok',
      fetchImpl: async () =>
        jsonResponse([{ id: 1, ...BOT_META, body: encodeCardComment(wrongTicketCard) }]),
      labelAppliedAt: T_LABEL,
    });
    expect(foundWrong).toBeNull();

    // 3. 评论被编辑过（updated_at !== created_at）拒绝
    const foundEdited = await fetchLatestRootCauseCardFromIssue({
      repoFullName: 'org/repo',
      issueNumber: 1,
      token: 'tok',
      fetchImpl: async () =>
        jsonResponse([
          {
            id: 1,
            ...BOT_META,
            updated_at: '2026-12-31T01:06:00Z',
            body: encodeCardComment(realCard),
          },
        ]),
      labelAppliedAt: T_LABEL,
    });
    expect(foundEdited).toBeNull();

    // 4. 评论发布时间晚于维护者打标时间拒绝（防打标后投递伪造卡）
    const foundLate = await fetchLatestRootCauseCardFromIssue({
      repoFullName: 'org/repo',
      issueNumber: 1,
      token: 'tok',
      fetchImpl: async () =>
        jsonResponse([
          {
            id: 1,
            ...BOT_META,
            created_at: '2026-12-31T03:00:00Z',
            updated_at: '2026-12-31T03:00:00Z',
            body: encodeCardComment(realCard),
          },
        ]),
      labelAppliedAt: T_LABEL,
    });
    expect(foundLate).toBeNull();

    // 5. 卡片缺失/0 createdAt 即使自哈希合法也拒绝；显式 expectedTicketId 不符也拒绝
    const noCreatedBase = { ...realCard };
    delete noCreatedBase.rootCauseHash;
    delete noCreatedBase.createdAt;
    const noCreatedCard = { ...noCreatedBase, rootCauseHash: hashObjectSha256(noCreatedBase) };
    for (const bad of [noCreatedCard, { ...makeCard(expectedId, { createdAt: 0 }) }]) {
      const foundBad = await fetchLatestRootCauseCardFromIssue({
        repoFullName: 'org/repo',
        issueNumber: 1,
        token: 'tok',
        fetchImpl: async () => jsonResponse([{ id: 1, ...BOT_META, body: encodeCardComment(bad) }]),
        labelAppliedAt: T_LABEL,
      });
      expect(foundBad).toBeNull();
    }
    const foundMismatchExpected = await fetchLatestRootCauseCardFromIssue({
      repoFullName: 'org/repo',
      issueNumber: 1,
      token: 'tok',
      fetchImpl: async () =>
        jsonResponse([{ id: 1, ...BOT_META, body: encodeCardComment(realCard) }]),
      labelAppliedAt: T_LABEL,
      expectedTicketId: 'gh-other-repo-9',
    });
    expect(foundMismatchExpected).toBeNull();
  });

  it('评论超过 100 条时拉取第 2 页找到合法 Bot 卡', async () => {
    const ticketId = buildGithubTicketId('org/repo', 12);
    const realCard = makeCard(ticketId);
    const filler = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      ...BOT_META,
      body: `普通评论 ${i}`,
    }));
    const calls = [];
    const fetchImpl = vi.fn(async (url) => {
      calls.push(url);
      const page = new URL(url).searchParams.get('page');
      return jsonResponse(
        page === '1' ? filler : [{ id: 101, ...BOT_META, body: encodeCardComment(realCard) }]
      );
    });
    const found = await fetchLatestRootCauseCardFromIssue({
      repoFullName: 'org/repo',
      issueNumber: 12,
      token: 'tok',
      fetchImpl,
      labelAppliedAt: T_LABEL,
    });
    expect(found?.rootCauseHash).toBe(realCard.rootCauseHash);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('per_page=100&page=1');
    expect(calls[1]).toContain('per_page=100&page=2');
  });

  it('timeline 分页合并后正确识别后面页最新 labeled 或 unlabeled', async () => {
    const firstPage = [
      {
        event: 'labeled',
        label: { name: 'hitl:approved-fix' },
        actor: { login: 'early-human' },
        created_at: '2026-12-31T00:30:00Z',
      },
      ...Array.from({ length: 99 }, () => ({ event: 'commented' })),
    ];
    const mkFetch = (secondPage) =>
      vi.fn(async (url) => {
      if (url.includes('/timeline')) {
        return jsonResponse(
          new URL(url).searchParams.get('page') === '1' ? firstPage : secondPage
        );
      }
      if (url.includes('/permission')) {
        return jsonResponse({ permission: 'write', role_name: 'write' });
      }
      return jsonResponse({ labels: [{ name: 'hitl:approved-fix' }] });
      });

    const audit1 = await fetchIssueLabelsAndApprovalAudit({
      repoFullName: 'org/repo',
      issueNumber: 5,
      token: 'tok',
      fetchImpl: mkFetch([
        {
          event: 'labeled',
          label: { name: 'hitl:approved-fix' },
          actor: { login: 'late-human' },
          created_at: T_LABEL,
        },
      ]),
    });
    expect(audit1.labelActor).toBe('late-human');
    expect(audit1.labelAppliedAt).toBe(T_LABEL);
    expect(audit1.labels).toEqual(['hitl:approved-fix']);

    const audit2 = await fetchIssueLabelsAndApprovalAudit({
      repoFullName: 'org/repo',
      issueNumber: 5,
      token: 'tok',
      fetchImpl: mkFetch([
        {
          event: 'unlabeled',
          label: { name: 'hitl:approved-fix' },
          actor: { login: 'late-human' },
          created_at: '2026-12-31T03:00:00Z',
        },
      ]),
    });
    expect(audit2.labelActor).toBeNull();
    expect(audit2.labelAppliedAt).toBeNull();
  });

  it('CLI github-context 先 audit 后 card：伪造评论在最后仍恢复 Bot 真卡并落库真实 labels', async () => {
    const stateDir = makeTempDir();
    const ticketId = buildGithubTicketId('org/repo', 7);
    const realCard = makeCard(ticketId);
    const forgedCard = makeCard(ticketId, { summary: '伪造' });
    const fetchImpl = vi.fn(async (url) => {
      const u = new URL(url);
      if (u.pathname === '/repos/org/repo/issues/7') {
        return jsonResponse({ labels: [{ name: 'hitl:approved-fix' }, { name: 'bug' }] });
      }
      if (u.pathname.endsWith('/timeline')) {
        return jsonResponse([
          {
            event: 'labeled',
            label: { name: 'hitl:approved-fix' },
            actor: { login: 'maintainer-li' },
            created_at: T_LABEL,
          },
        ]);
      }
      if (u.pathname.includes('/collaborators/') && u.pathname.endsWith('/permission')) {
        return jsonResponse({ permission: 'admin', role_name: 'admin' });
      }
      if (u.pathname.endsWith('/comments')) {
        return jsonResponse([
          { id: 1, ...BOT_META, body: encodeCardComment(realCard) },
          {
            id: 2,
            user: { login: 'evil-outsider', type: 'User' },
            created_at: '2026-12-31T01:50:00Z',
            updated_at: '2026-12-31T01:50:00Z',
            body: encodeCardComment(forgedCard),
          },
        ]);
      }
      return jsonResponse({}, 404);
    });

    const out = [];
    const err = [];
    const code = await main(
      ['github-context', '--repo', 'org/repo', '--issue-number', '7', '--state-dir', stateDir],
      {
        env: { GITHUB_TOKEN: 'tok' },
        fetchImpl,
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
      }
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join(''));
    expect(parsed.hasCard).toBe(true);
    expect(parsed.rootCauseHash).toBe(realCard.rootCauseHash);
    expect(parsed.labelActor).toBe('maintainer-li');

    const store = new StateStore({ stateDir });
    expect(store.getCard(ticketId).rootCauseHash).toBe(realCard.rootCauseHash);
    expect(store.getTicket(ticketId).labels).toEqual(['hitl:approved-fix', 'bug']);
    // 确认真卡评论先于打标时间，audit 请求先于 card 请求
    expect(fetchImpl.mock.calls[0][0]).toContain('/issues/7');
    expect(fetchImpl.mock.calls[1][0]).toContain('/timeline');
  });
});

async function startWebhook(options = {}) {
  const stateDir = options.stateDir || makeTempDir('dt-wh-');
  const stateStore = options.stateStore || new StateStore({ stateDir });
  const secret = options.secret || 'wh-hardening-secret';
  const server = createDefectWebhookServer({
    secret,
    logger: { error() {}, log() {}, warn() {} },
    ...options,
    stateStore,
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    url: `http://127.0.0.1:${server.address().port}/webhook/defect`,
    stateStore,
    secret,
  };
}

async function postSigned(url, secret, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': `sha256=${computeHmacSha256(body, secret)}`,
      ...extraHeaders,
    },
    body,
  });
  return { status: res.status, body: await res.json() };
}

describe('Webhook 两阶段去重、失败可重投与超时取消', () => {
  it('首次 onTicket 抛错返回 500 后同 deliveryId 重投会再次执行；成功后持久去重', async () => {
    let attempts = 0;
    const onTicket = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transient handler failure');
      return { ok: true };
    });
    const { url, secret } = await startWebhook({ onTicket });
    const payload = { id: 'retry-ticket-1', title: '崩溃报错' };
    const r1 = await postSigned(url, secret, payload, { 'x-github-delivery': 'delivery-retry-1' });
    const r2 = await postSigned(url, secret, payload, { 'x-github-delivery': 'delivery-retry-1' });
    const r3 = await postSigned(url, secret, payload, { 'x-github-delivery': 'delivery-retry-1' });
    expect(r1.status).toBe(500);
    expect(r2.status).toBe(200);
    expect(r2.body.duplicate).toBe(false);
    expect(r3.status).toBe(200);
    expect(r3.body.duplicate).toBe(true);
    expect(onTicket).toHaveBeenCalledTimes(2);
  });

  it('handler 超时触发 signal.abort 并可立即重投；相同 body 换 x-request-id 仍判重放', async () => {
    let abortedObserved = false;
    let calls = 0;
    const onTicket = vi.fn(async (_ticket, ctx) => {
      calls += 1;
      const thisCall = calls;
      if (thisCall === 1) {
        ctx.signal.addEventListener('abort', () => {
          abortedObserved = true;
        });
        await new Promise((r) => setTimeout(r, 200));
        return { late: true };
      }
      return { ok: true };
    });
    const { url, secret } = await startWebhook({ onTicket, handlerTimeoutMs: 50 });
    const payload = { id: 'timeout-ticket-1', title: '超时测试' };
    const r1 = await postSigned(url, secret, payload, { 'x-request-id': 'req-A' });
    expect(r1.status).toBe(500);
    expect(abortedObserved).toBe(true);

    // 超时后重投不卡去重键
    const r2 = await postSigned(url, secret, payload, { 'x-request-id': 'req-B' });
    expect(r2.status).toBe(200);
    expect(r2.body.duplicate).toBe(false);

    // 不同 payload 重放换 x-request-id：同 body 再次发送命中 duplicate 不执行 handler
    const before = calls;
    const r3 = await postSigned(url, secret, payload, { 'x-request-id': 'req-C' });
    expect(r3.body.duplicate).toBe(true);
    expect(calls).toBe(before);
  });

  it('旧式仅 isDuplicate 的自定义 stateStore 回退兼容', async () => {
    const fakeStore = {
      isDuplicate: () => false,
      saveTicket: vi.fn(),
      getTicket: () => null,
      updateTicketStatus: vi.fn(),
    };
    const onTicket = vi.fn(async () => ({ ok: true }));
    const { url, secret } = await startWebhook({ stateStore: fakeStore, onTicket });
    const r = await postSigned(url, secret, { id: 'legacy-1', title: 'x' });
    expect(r.status).toBe(200);
    expect(onTicket).toHaveBeenCalledTimes(1);
  });

  it('CLI serve 默认 autoFixOnLabel=false 收到人类审批标签后仅更新 approved_for_fix 不自动修复', async () => {
    const stateDir = makeTempDir('dt-serve-label-');
    const store = new StateStore({ stateDir });
    const ticketId = buildGithubTicketId('org/repo', 21);
    const card = makeCard(ticketId, { createdAt: Date.now() - 60_000 });
    store.saveTicket({
      ticketId,
      title: card.title,
      labels: ['bug'],
      status: TICKET_STATUS.AWAITING_GATE1_APPROVAL,
    });
    store.saveCard(card);

    const secret = 'serve-label-secret-123';
    const io = { stdout: () => {}, stderr: () => {} };
    const handle = await main(
      ['serve', '--state-dir', stateDir, '--repo-root', process.cwd(), '--port', '0'],
      { env: { DEFECT_TRIAGE_WEBHOOK_SECRET: secret }, returnHandle: true, ...io }
    );
    servers.push(handle.server);
    const port = handle.server.address().port;
    const payload = {
      action: 'labeled',
      label: { name: 'hitl:approved-fix' },
      sender: { login: 'human-maintainer-wang', type: 'User' },
      repository: { full_name: 'org/repo' },
      issue: {
        number: 21,
        title: card.title,
        body: 'body',
        labels: ['bug', 'hitl:approved-fix'],
      },
    };
    const r = await postSigned(`http://127.0.0.1:${port}/webhook/defect`, secret, payload);
    expect(r.status).toBe(200);
    expect(r.body.result.approved).toBe(true);
    expect(r.body.result.autoFixTriggered).toBe(false);
    const ticket = store.getTicket(ticketId);
    expect(ticket.status).toBe('approved_for_fix');
    expect(ticket.approvalMethod).toBe('github_label');
    expect(ticket.labelActor).toBe('human-maintainer-wang');

    // Bot / 非 User sender.type 一律拒绝审批
    const botPayload = {
      ...payload,
      sender: { login: 'pretend-human', type: 'Bot' },
      issue: { ...payload.issue, number: 22 },
    };
    const botTicketId = buildGithubTicketId('org/repo', 22);
    const botCard = makeCard(botTicketId, { createdAt: Date.now() - 60_000 });
    store.saveTicket({
      ticketId: botTicketId,
      title: botCard.title,
      labels: ['bug'],
      status: TICKET_STATUS.AWAITING_GATE1_APPROVAL,
    });
    store.saveCard(botCard);
    const rBot = await postSigned(`http://127.0.0.1:${port}/webhook/defect`, secret, botPayload);
    expect(rBot.status).toBe(200);
    expect(rBot.body.result.approved).toBe(false);
    expect(rBot.body.result.reasonCode).toBe('GATE1_NON_USER_LABEL_ACTOR');
    expect(store.getTicket(botTicketId).status).toBe('awaiting_gate1_approval');
  });

  it('CLI serve 配置 GitHub token 时强制校验审批人仓库权限，且校验根因卡保护路径', async () => {
    const stateDir = makeTempDir('dt-serve-perm-');
    const store = new StateStore({ stateDir });
    const ticketId = buildGithubTicketId('org/repo', 31);
    const card = makeCard(ticketId, { createdAt: Date.now() - 60_000 });
    store.saveTicket({
      ticketId,
      title: card.title,
      labels: ['bug'],
      status: TICKET_STATUS.AWAITING_GATE1_APPROVAL,
    });
    store.saveCard(card);

    // 走私保护路径的卡（ticket 32）
    const badTicketId = buildGithubTicketId('org/repo', 32);
    const badCard = makeCard(badTicketId, {
      createdAt: Date.now() - 60_000,
      candidateFiles: ['package.json'],
    });
    store.saveTicket({
      ticketId: badTicketId,
      title: badCard.title,
      labels: ['bug'],
      status: TICKET_STATUS.AWAITING_GATE1_APPROVAL,
    });
    store.saveCard(badCard);

    const permSpy = vi.fn(async ({ username }) => ({
      allowed: username === 'maintainer-alice',
      permission: username === 'maintainer-alice' ? 'write' : 'read',
    }));
    const secret = 'serve-perm-secret-456';
    const io = { stdout: () => {}, stderr: () => {} };
    const handle = await main(
      ['serve', '--state-dir', stateDir, '--repo-root', process.cwd(), '--port', '0'],
      {
        env: { DEFECT_TRIAGE_WEBHOOK_SECRET: secret, GITHUB_TOKEN: 'gh-tok' },
        returnHandle: true,
        verifyGithubApproverPermission: permSpy,
        ...io,
      }
    );
    servers.push(handle.server);
    const port = handle.server.address().port;

    // 无仓库写权限用户被拒绝
    const rReadOnly = await postSigned(`http://127.0.0.1:${port}/webhook/defect`, secret, {
      action: 'labeled',
      label: { name: 'hitl:approved-fix' },
      sender: { login: 'outsider-read', type: 'User' },
      repository: { full_name: 'org/repo' },
      issue: { number: 31, title: card.title, body: 'b', labels: ['hitl:approved-fix'] },
    });
    expect(rReadOnly.body.result.approved).toBe(false);
    expect(rReadOnly.body.result.reasonCode).toBe('GATE1_LABEL_ACTOR_NO_REPO_PERMISSION');
    expect(permSpy).toHaveBeenCalledTimes(1);

    // 走私保护路径卡直接被 validateCardPathsForRepo 拦截
    const rBadCard = await postSigned(`http://127.0.0.1:${port}/webhook/defect`, secret, {
      action: 'labeled',
      label: { name: 'hitl:approved-fix' },
      sender: { login: 'maintainer-alice', type: 'User' },
      repository: { full_name: 'org/repo' },
      issue: { number: 32, title: badCard.title, body: 'b', labels: ['hitl:approved-fix'] },
    });
    expect(rBadCard.body.result.approved).toBe(false);
    expect(rBadCard.body.result.reasonCode).toBe('CARD_PROTECTED_PATH');

    // write 权限用户 + 合法卡通过
    const rWrite = await postSigned(`http://127.0.0.1:${port}/webhook/defect`, secret, {
      action: 'labeled',
      label: { name: 'hitl:approved-fix' },
      sender: { login: 'maintainer-alice', type: 'User' },
      repository: { full_name: 'org/repo' },
      issue: { number: 31, title: card.title, body: 'b', labels: ['hitl:approved-fix'] },
    });
    expect(rWrite.body.result.approved).toBe(true);
    expect(rWrite.body.result.permissionVerified).toBe(true);
  });
});

describe('跨进程去重锁、状态常量与分诊幂等', () => {
  it('4 个并发 Node 子进程对同 key isDuplicate 恰好 1 个 false、3 个 true', async () => {
    const stateDir = makeTempDir('dt-lock-');
    const moduleUrl = pathToFileURL(
      path.resolve(process.cwd(), 'tools/defect-triage/state-store.mjs')
    ).href;
    const script = [
      `import { StateStore } from ${JSON.stringify(moduleUrl)};`,
      `const store = new StateStore({ stateDir: ${JSON.stringify(stateDir)} });`,
      `process.stdout.write(String(store.isDuplicate('shared-key')));`,
    ].join('\n');

    const runOne = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += d.toString()));
        child.stderr.on('data', (d) => (err += d.toString()));
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${err}`))
        );
      });

    const results = await Promise.all([runOne(), runOne(), runOne(), runOne()]);
    expect(results.filter((r) => r === 'false')).toHaveLength(1);
    expect(results.filter((r) => r === 'true')).toHaveLength(3);
  });

  it('TICKET_STATUS 冻结且 updateTicketStatus 拒绝未定义状态字符串', () => {
    expect(Object.isFrozen(TICKET_STATUS)).toBe(true);
    expect(() => assertValidTicketStatus('totally_made_up')).toThrow();
    const store = new StateStore({ stateDir: makeTempDir() });
    expect(() => store.updateTicketStatus('t-1', 'totally_made_up')).toThrow();
    store.updateTicketStatus('t-1', TICKET_STATUS.RECEIVED);
    expect(store.getTicket('t-1').status).toBe('received');
  });

  it('重跑分诊同内容复用原卡不作废审批；内容变化则换卡使旧审批失效', async () => {
    const stateStore = new StateStore({ stateDir: makeTempDir() });
    const ticket = {
      ticketId: 'bug-rerun-idem-1',
      title: '采购单保存报错 500',
      body: '点击保存后接口报错失败',
    };
    const r1 = await triageTicket({
      ticket,
      repoRoot: process.cwd(),
      stateStore,
      nowMs: 1_700_000_000_000,
    });
    const ap = recordLocalApproval({
      stateStore,
      rootCauseCard: r1.rootCauseCard,
      approvedBy: 'lead-dev-chen',
    });
    expect(ap.ok).toBe(true);
    expect(stateStore.getTicket(ticket.ticketId).status).toBe('approved_for_fix');

    const r2 = await triageTicket({
      ticket,
      repoRoot: process.cwd(),
      stateStore,
      nowMs: 1_700_000_999_999,
    });
    expect(r2.rootCauseCard.rootCauseHash).toBe(r1.rootCauseCard.rootCauseHash);
    expect(r2.rootCauseCard.createdAt).toBe(r1.rootCauseCard.createdAt);
    expect(r2.status).toBe('approved_for_fix');
    expect(stateStore.getTicket(ticket.ticketId).status).toBe('approved_for_fix');
    expect(
      verifyGate1Approval({
        ticketId: ticket.ticketId,
        rootCauseCard: r2.rootCauseCard,
        stateStore,
      }).approved
    ).toBe(true);

    const r3 = await triageTicket({
      ticket: { ...ticket, title: ticket.title + '（补充：特定分公司必现）' },
      repoRoot: process.cwd(),
      stateStore,
      nowMs: 1_700_002_000_000,
    });
    expect(r3.rootCauseCard.rootCauseHash).not.toBe(r1.rootCauseCard.rootCauseHash);
    expect(r3.status).toBe('awaiting_gate1_approval');
    expect(stateStore.getTicket(ticket.ticketId).status).toBe('awaiting_gate1_approval');
    expect(
      verifyGate1Approval({
        ticketId: ticket.ticketId,
        rootCauseCard: r3.rootCauseCard,
        stateStore,
      }).approved
    ).toBe(false);
  });
});

describe('AI 超时预算与 SSRF 网段补充', () => {
  it('SSRF 拒绝 CGNAT/NAT64/IPv4-compatible 私网地址，放行 CGNAT 两侧公网段', () => {
    for (const u of [
      'https://100.64.0.1/v1',
      'https://100.127.255.255/v1',
      'https://[64:ff9b::7f00:1]/v1',
      'https://[64:ff9b::808:808]/v1',
      'https://[::7f00:1]/v1',
    ]) {
      expect(() => assertSafeAiEndpoint(u)).toThrow();
    }
    expect(assertSafeAiEndpoint('https://100.63.255.255/v1')).toBe('https://100.63.255.255/v1');
    expect(assertSafeAiEndpoint('https://100.128.0.1/v1')).toBe('https://100.128.0.1/v1');
  });

  it('createHttpAiClient 支持单次 timeoutMs 覆盖预算；llm-generators 传递自身 timeoutMs', async () => {
    const client = createHttpAiClient({
      apiKey: 'k',
      apiUrl: 'https://api.example.com/v1',
      model: 'm',
      timeoutMs: 5000,
      fetchImpl: () => new Promise(() => {}),
    });
    const start = Date.now();
    await expect(client([], { timeoutMs: 30 })).rejects.toThrow('AI_REQUEST_TIMEOUT');
    expect(Date.now() - start).toBeLessThan(1000);

    let capturedOpts = null;
    const spyClient = async (_messages, opts) => {
      capturedOpts = opts;
      return '```json\n[{"path":"src/calc.mjs","content":"export const x = 1;"}]\n```';
    };
    const gens = createLlmSandboxGenerators({ aiClient: spyClient, timeoutMs: 4321 });
    const files = await gens.generateFixPatch({
      ticket: { title: 't' },
      rootCauseCard: {},
      attempt: 1,
    });
    expect(files).toHaveLength(1);
    expect(capturedOpts.timeoutMs).toBe(4321);
    expect(capturedOpts.signal).toBeInstanceOf(AbortSignal);

    const badGen = createLlmSandboxGenerators({ aiClient: async () => '{"files":"not-array"}' });
    await expect(badGen.generateFixPatch({ ticket: {}, rootCauseCard: {} })).rejects.toThrow();
  });
});
