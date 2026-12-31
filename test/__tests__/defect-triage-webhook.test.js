import { describe, it, expect, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { StateStore } from '../../tools/defect-triage/state-store.mjs';
import { adaptWebhookPayload } from '../../tools/defect-triage/adapters.mjs';
import {
  computeHmacSha256,
  verifyWebhookSignature,
  createDefectWebhookServer,
} from '../../tools/defect-triage/webhook.mjs';

const SECRET = 'test-webhook-secret-123';
const WEBHOOK_PATH = '/webhook/defect';

const cleanupFns = [];

afterEach(async () => {
  while (cleanupFns.length) {
    const fn = cleanupFns.pop();
    await fn();
  }
});

function makeTempStateDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-defect-webhook-test-'));
  cleanupFns.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startServer(options = {}) {
  const stateDir = options.stateDir || makeTempStateDir();
  const stateStore = options.stateStore || new StateStore({ stateDir });
  const server = createDefectWebhookServer({
    secret: SECRET,
    logger: { error() {}, log() {}, warn() {} },
    ...options,
    stateStore,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanupFns.push(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      })
  );
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}${options.path || WEBHOOK_PATH}`;
  return { server, url, stateStore, stateDir, port };
}

function signedHeaders(body, extra = {}) {
  return {
    'content-type': 'application/json',
    'x-hub-signature-256': `sha256=${computeHmacSha256(body, SECRET)}`,
    ...extra,
  };
}

async function postJson(url, payload, headers = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const res = await fetch(url, { method: 'POST', headers: signedHeaders(body, headers), body });
  const json = await res.json();
  return { status: res.status, body: json };
}

function postChunkedWithoutLength(url, chunks) {
  const u = new URL(url);
  const bodyBuf = Buffer.concat(chunks);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-defect-signature': computeHmacSha256(bodyBuf, SECRET),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (d) => {
          data += d.toString('utf8');
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('error', reject);
    req.write(chunks[0]);
    setTimeout(() => {
      for (const chunk of chunks.slice(1)) req.write(chunk);
      req.end();
    }, 20);
  });
}

describe('defect-triage webhook 验签、限长与路由', () => {
  it('无 secret 立即 fail-closed 抛错；验签工具拒绝空 secret', () => {
    expect(() => createDefectWebhookServer({})).toThrow(/DEFECT_TRIAGE_WEBHOOK_SECRET/);
    expect(() => createDefectWebhookServer({ secret: '' })).toThrow();
    expect(verifyWebhookSignature({ rawBody: 'x', headers: {}, secret: '' })).toBe(false);
    expect(
      verifyWebhookSignature({
        rawBody: 'x',
        headers: { 'x-hub-signature-256': 'sha256=nothex' },
        secret: SECRET,
      })
    ).toBe(false);
  });

  it('错误签名、无签名、篡改 body 均 401 且不触发 onTicket；非 POST 405、错路径 404', async () => {
    const onTicket = vi.fn(() => ({ ok: true }));
    const { url } = await startServer({ onTicket });
    const payload = { id: 't-sec-1', title: 'login crash' };
    const raw = JSON.stringify(payload);

    const noSig = await fetch(url, { method: 'POST', body: raw });
    expect(noSig.status).toBe(401);

    const badSig = await fetch(url, {
      method: 'POST',
      body: raw,
      headers: { 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` },
    });
    expect(badSig.status).toBe(401);

    const tampered = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ ...payload, title: 'hacked' }),
      headers: { 'x-hub-signature-256': `sha256=${computeHmacSha256(raw, SECRET)}` },
    });
    expect(tampered.status).toBe(401);

    // 裸 hex 签名头可用
    const bareHex = await fetch(url, {
      method: 'POST',
      body: raw,
      headers: { 'x-signature-256': computeHmacSha256(raw, SECRET) },
    });
    expect(bareHex.status).toBe(200);

    const getRes = await fetch(url, { method: 'GET' });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');

    const notFound = await fetch(url.replace(WEBHOOK_PATH, '/other'), {
      method: 'POST',
      headers: signedHeaders(raw),
      body: raw,
    });
    expect(notFound.status).toBe(404);

    const preflight = await fetch(url, { method: 'OPTIONS' });
    expect(preflight.status).toBe(204);

    // onTicket 未被未授权请求触发（bareHex 合法调用了 1 次）
    expect(onTicket).toHaveBeenCalledTimes(1);
  });

  it('超大 Content-Length 与分块大 body 均 413 且不触发回调；坏 JSON 返回 400', async () => {
    const onTicket = vi.fn();
    const { url } = await startServer({ onTicket, maxBodyBytes: 1024 });

    const bigStr = 'a'.repeat(5000);
    const bigRes = await postJson(url, { id: 'big-1', body: bigStr });
    expect(bigRes.status).toBe(413);
    expect(bigRes.body.error).toBe('payload_too_large');

    const chunks = [
      Buffer.from(JSON.stringify({ id: 'big-2', body: 'b'.repeat(800) })),
      Buffer.from('x'.repeat(800)),
    ];
    const chunkRes = await postChunkedWithoutLength(url, chunks);
    expect(chunkRes.status).toBe(413);

    const badJson = await postJson(url, '{broken json');
    expect(badJson.status).toBe(400);
    expect(badJson.body.error).toBe('invalid_json');

    expect(onTicket).not.toHaveBeenCalled();
  });
});

describe('defect-triage webhook 幂等与事件分发', () => {
  it('同 body 幂等不受未签名 deliveryId 头影响（防改头重放），不同工单均处理', async () => {
    const onTicket = vi.fn((ticket) => ({ lane: 'suspected_bug', id: ticket.ticketId }));
    const { url } = await startServer({ onTicket });
    const p1 = { id: 't-1', title: 'crash 1' };
    const p2 = { id: 't-2', title: 'crash 2' };

    const r1 = await postJson(url, p1, { 'x-github-delivery': 'del-1' });
    expect(r1.status).toBe(200);
    expect(r1.body.duplicate).toBe(false);
    expect(r1.body.result.lane).toBe('suspected_bug');

    const r2 = await postJson(url, p1, { 'x-github-delivery': 'del-1' });
    expect(r2.status).toBe(200);
    expect(r2.body.duplicate).toBe(true);

    // 相同已签名 body 即使更换 delivery 头，也命中内容派生的幂等键（重放不执行 handler）
    const r3 = await postJson(url, p1, { 'x-github-delivery': 'del-other' });
    const r4 = await postJson(url, p1);
    expect(r3.body.duplicate).toBe(true);
    expect(r4.body.duplicate).toBe(true);

    const r5 = await postJson(url, p2);
    expect(r5.body.ticketId).toBe('t-2');
    expect(onTicket).toHaveBeenCalledTimes(2);
  });

  it('GitHub opened 落库且回调可更新状态；labeled 审批标签注入回调与默认落库分支', async () => {
    const onTicket = vi.fn(async (ticket, { stateStore }) => {
      stateStore.updateTicketStatus(ticket.ticketId, 'awaiting_gate1_approval');
      return { lane: 'suspected_bug' };
    });
    const { url, stateStore } = await startServer({ onTicket });

    const ghOpened = {
      action: 'opened',
      repository: { full_name: 'KK-Team/KK-Image' },
      sender: { login: 'alice' },
      issue: {
        number: 42,
        title: '导出报错 500',
        body: 'click export failed',
        labels: ['bug', { name: 'urgent' }, 'bug'],
        html_url: 'https://github.example/42',
      },
    };
    const r1 = await postJson(url, ghOpened, { 'x-github-delivery': 'gh-del-1' });
    expect(r1.status).toBe(200);
    expect(r1.body.result).toEqual({ lane: 'suspected_bug' });
    const savedId = r1.body.ticketId;
    expect(savedId).toBe('gh-KK-Team-KK-Image-42');
    const saved = stateStore.getTicket(savedId);
    expect(saved.status).toBe('awaiting_gate1_approval');
    expect(saved.labels).toEqual(['bug', 'urgent']);

    // 注入 onLabelEvent 分支
    const onLabelEvent = vi.fn((evt) => ({ handled: evt.isApprovalLabel }));
    const srv2 = await startServer({ onLabelEvent });
    const labeled = {
      action: 'labeled',
      label: { name: 'hitl:approved-fix' },
      sender: { login: 'bob' },
      repository: { full_name: 'KK-Team/KK-Image' },
      issue: ghOpened.issue,
    };
    const l1 = await postJson(srv2.url, labeled, { 'x-github-delivery': 'gh-lab-1' });
    expect(l1.status).toBe(200);
    expect(l1.body.result).toEqual({ handled: true });
    expect(onLabelEvent).toHaveBeenCalledTimes(1);
    expect(onLabelEvent.mock.calls[0][0].isApprovalLabel).toBe(true);
    const l1Dup = await postJson(srv2.url, labeled, { 'x-github-delivery': 'gh-lab-1' });
    expect(l1Dup.body.duplicate).toBe(true);
    expect(onLabelEvent).toHaveBeenCalledTimes(1);

    // 未注入 onLabelEvent：默认落库状态分支
    const l2 = await postJson(url, labeled, { 'x-github-delivery': 'gh-lab-2' });
    expect(l2.status).toBe(202);
    expect(l2.body.isApprovalLabel).toBe(true);
    expect(l2.body.label).toBe('hitl:approved-fix');
    expect(stateStore.getTicket(savedId).status).toBe('gate1_label_received');

    // 未存在工单收到非审批 label 也能落库
    const otherLabeled = {
      ...labeled,
      label: { name: 'triage' },
      issue: { ...ghOpened.issue, number: 99 },
    };
    const l3 = await postJson(url, otherLabeled, { 'x-github-delivery': 'gh-lab-3' });
    expect(l3.status).toBe(202);
    expect(l3.body.isApprovalLabel).toBe(false);
    expect(stateStore.getTicket('gh-KK-Team-KK-Image-99').status).toBe('label_received');

    // 其它 GitHub action 忽略
    const ignored = await postJson(url, { ...ghOpened, action: 'closed' });
    expect(ignored.status).toBe(200);
    expect(ignored.body).toEqual({ ok: true, ignored: true, reasonCode: 'IGNORED_GITHUB_ACTION' });
  });

  it('飞书 challenge 验签与消息提取、企微 text.content、通用 JSON 边界', async () => {
    const onTicket = vi.fn(() => ({ handled: true }));
    const { url, stateStore } = await startServer({ onTicket });

    const challengeBody = JSON.stringify({
      type: 'url_verification',
      challenge: 'ch-abc-123',
      token: 'tok',
    });
    const badChallenge = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-lark-signature': 'bad' },
      body: challengeBody,
    });
    expect(badChallenge.status).toBe(401);

    const okChallenge = await fetch(url, {
      method: 'POST',
      headers: signedHeaders(challengeBody, {
        'x-lark-signature': computeHmacSha256(challengeBody, SECRET),
      }),
      body: challengeBody,
    });
    expect(okChallenge.status).toBe(200);
    expect(await okChallenge.json()).toEqual({ challenge: 'ch-abc-123' });

    const fsMsg = {
      schema: '2.0',
      header: { event_type: 'im.message.receive_v1', event_id: 'evt_fs_1' },
      event: {
        sender: { sender_id: { open_id: 'ou_123' } },
        message: {
          message_id: 'om_123',
          content: JSON.stringify({ text: '系统登录白屏无法打开' }),
        },
      },
    };
    const fsRes = await postJson(url, fsMsg);
    expect(fsRes.status).toBe(200);
    expect(fsRes.body.ticketId).toBe('fs-om_123');
    const fsTicket = stateStore.getTicket('fs-om_123');
    expect(fsTicket.body).toBe('系统登录白屏无法打开');
    expect(fsTicket.author).toBe('ou_123');

    const wecom = {
      msgtype: 'text',
      msgid: 'wc_msg_1',
      from: { userid: 'zhangsan' },
      text: { content: '支付回调失败' },
    };
    const wcRes = await postJson(url, wecom);
    expect(wcRes.status).toBe(200);
    expect(wcRes.body.ticketId).toBe('wecom-wc_msg_1');
    expect(stateStore.getTicket('wecom-wc_msg_1').body).toBe('支付回调失败');

    const noId = await postJson(url, { title: '只有标题没有ID' });
    expect(noId.status).toBe(400);
    expect(noId.body.error).toBe('MISSING_TICKET_ID');

    const emptyObj = await postJson(url, {});
    expect(emptyObj.status).toBe(200);
    expect(emptyObj.body.ignored).toBe(true);
    expect(emptyObj.body.reasonCode).toBe('UNSUPPORTED_PAYLOAD');

    expect(onTicket).toHaveBeenCalledTimes(2);
  });

  it('onTicket 异常与超时返回 500 handler_failed 且服务继续存活', async () => {
    const logs = [];
    const onTicket = vi.fn(async (ticket) => {
      if (ticket.ticketId === 'boom') throw new Error('internal secret stack detail');
      if (ticket.ticketId === 'slow') {
        await new Promise((r) => setTimeout(r, 200));
        return { late: true };
      }
      return { ok: true };
    });
    const { url } = await startServer({
      onTicket,
      handlerTimeoutMs: 50,
      logger: { error: (...args) => logs.push(args.join(' ')) },
    });

    const r1 = await postJson(url, { id: 'boom', title: 'x' });
    expect(r1.status).toBe(500);
    expect(r1.body).toEqual({ ok: false, error: 'handler_failed' });
    expect(JSON.stringify(r1.body)).not.toContain('internal secret');

    const r2 = await postJson(url, { id: 'slow', title: 'x' });
    expect(r2.status).toBe(500);
    expect(r2.body.error).toBe('handler_failed');

    const r3 = await postJson(url, { id: 'fine', title: 'x' });
    expect(r3.status).toBe(200);
    expect(r3.body.result).toEqual({ ok: true });
    expect(logs.length).toBeGreaterThanOrEqual(2);
  });

  it('适配器纯函数：hashObjectSha256 无关的 ticketId 安全字符与通用回退', () => {
    const evt = adaptWebhookPayload({
      deliveryId: 'deliv-xyz',
      payload: { text: 'hello world', labels: 'a, b, a' },
      nowMs: 12345,
    });
    expect(evt.kind).toBe('ticket');
    expect(evt.ticket.ticketId).toBe('deliv-xyz');
    expect(evt.ticket.labels).toEqual(['a', 'b']);
    expect(evt.ticket.createdAt).toBe(12345);

    const bad = adaptWebhookPayload({ payload: { text: 'orphan text' } });
    expect(bad).toEqual({ kind: 'invalid', reasonCode: 'MISSING_TICKET_ID' });

    expect(crypto.createHash('sha256').update('x').digest('hex')).toHaveLength(64);
  });
});

describe('defect-triage webhook 安全加固边界', () => {
  it('分块请求在超限后继续推送大量后续 chunk 仍只响应一次 413，服务保持健康', async () => {
    const onTicket = vi.fn();
    const { url } = await startServer({ onTicket, maxBodyBytes: 256 });
    const u = new URL(url);

    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        },
        (res) => {
          let data = '';
          res.on('data', (d) => {
            data += d.toString('utf8');
          });
          res.on('end', () => {
            resolve({ statusCode: res.statusCode, data });
          });
        }
      );
      req.on('error', reject);
      req.write(JSON.stringify({ id: 'chunk-over', body: 'a'.repeat(600) }));
      setTimeout(() => {
        // 超限后继续写多批数据（模拟慢速/持续发送客户端）
        try {
          for (let i = 0; i < 50; i += 1) req.write(Buffer.from('z'.repeat(1024)));
          req.end();
        } catch {
          // 服务端关闭连接时忽略客户端写错误
        }
      }, 30);
    });

    expect(status.statusCode).toBe(413);
    expect(JSON.parse(status.data)).toEqual({ ok: false, error: 'payload_too_large' });
    expect(onTicket).not.toHaveBeenCalled();

    // 服务未崩溃，后续正常合法请求仍正常处理
    const ok = await postJson(url, { id: 'after-413', title: 'ok after 413' });
    expect(ok.status).toBe(200);
    expect(onTicket).toHaveBeenCalledTimes(1);
  });

  it('跨实例持久化幂等：共享 stateDir 的两个服务实例/存储实例第二次仍判定 duplicate', async () => {
    const sharedDir = makeTempStateDir();
    const onTicket1 = vi.fn(() => ({ ok: true }));
    const onTicket2 = vi.fn(() => ({ ok: true }));
    const srv1 = await startServer({ stateDir: sharedDir, onTicket: onTicket1 });
    const srv2 = await startServer({ stateDir: sharedDir, onTicket: onTicket2 });
    const payload = { id: 'cross-instance-1', title: 'dedup across instances' };

    const r1 = await postJson(srv1.url, payload, { 'x-github-delivery': 'shared-delivery-1' });
    const r2 = await postJson(srv2.url, payload, { 'x-github-delivery': 'shared-delivery-1' });
    expect(r1.body.duplicate).toBe(false);
    expect(r2.body.duplicate).toBe(true);
    expect(onTicket1).toHaveBeenCalledTimes(1);
    expect(onTicket2).not.toHaveBeenCalled();

    // 自定义 stateStore 原生 isDuplicate 返回 true 时优先采用原生结果
    const fakeStore = {
      isDuplicate: () => true,
      saveTicket: vi.fn(),
      getTicket: () => null,
    };
    const srv3 = await startServer({ stateStore: fakeStore, onTicket: vi.fn() });
    const r3 = await postJson(srv3.url, payload);
    expect(r3.body.duplicate).toBe(true);
    expect(fakeStore.saveTicket).not.toHaveBeenCalled();
  });

  it('handler 异常日志脱敏 secret 并截断长度，不向客户端泄露内部详情', async () => {
    const logs = [];
    const { url } = await startServer({
      onTicket: async () => {
        throw new Error(`leak secret=${SECRET} body=${'b'.repeat(1000)}`);
      },
      logger: { error: (...args) => logs.push(args.join(' ')) },
    });
    const r = await postJson(url, { id: 'err-redact', title: 'x' });
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    expect(logs.length).toBe(1);
    expect(logs[0]).not.toContain(SECRET);
    expect(logs[0]).toContain('[redacted]');
    expect(logs[0].length).toBeLessThan(400);
  });
});
