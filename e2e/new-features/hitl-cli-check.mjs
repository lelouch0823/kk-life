#!/usr/bin/env node
/**
 * 子任务 3（HITL 缺陷三路分诊工具链）本地端到端自动化验证
 *
 * 覆盖：
 * - CLI 三路分诊：usage_inquiry / feature_request（需求池幂等）/ suspected_bug（根因卡 + Gate 1 未审批停住）
 * - Gate 1 门控：未审批 fix → exit 2 + blocked_gate1（优先于 AI 配置检查）；审批后无 AI 配置 → config_error 且状态落库
 * - 重跑分诊：同内容保留根因哈希与审批；内容变化使旧审批失效
 * - Webhook serve：缺失 secret fail-closed；GitHub/飞书/企微真实 HTTP 请求；HMAC 验签/篡改 401/超大 413/幂等去重
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '../..');
const CLI = path.join(ROOT, 'tools/defect-triage/cli.mjs');
const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-hitl-e2e-'));
const cleanEnv = { ...process.env };
delete cleanEnv.DEFECT_TRIAGE_AI_API_KEY;
delete cleanEnv.AI_API_KEY;
delete cleanEnv.DEFECT_TRIAGE_AI_URL;
delete cleanEnv.DEFECT_TRIAGE_AI_MODEL;

let passed = 0;
const failures = [];
function assert(cond, label) {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(label);
    console.log(`  ✗ ${label}`);
  }
}

function runCli(args, env = cleanEnv, extra = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 60_000,
    ...extra,
  });
  let json = null;
  try {
    const text = (res.stdout || '').trim();
    json = JSON.parse(text.slice(text.indexOf('{')));
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

const baseArgs = ['--repo-root', ROOT, '--state-dir', tmpState];

console.log('1) 三路分诊 CLI');
const usage = runCli([
  'triage',
  ...baseArgs,
  '--ticket-id',
  'e2e-usage-1',
  '--title',
  '如何给客户共享空间设置访问密码？',
  '--body',
  '请问如何给客户共享空间设置访问密码？',
  '--labels',
  '咨询',
]);
assert(usage.status === 0, 'usage_inquiry triage exit 0');
assert(usage.json?.lane === 'usage_inquiry', 'routes to usage_inquiry lane');
assert(usage.json?.status === 'replied', 'usage_inquiry marked replied');
assert(typeof usage.json?.reply === 'string' && usage.json.reply.length > 0, 'reply text returned');
assert(
  Array.isArray(usage.json?.docPaths) &&
    usage.json.docPaths.length >= 1 &&
    usage.json.docPaths.every((p) => fs.existsSync(path.join(ROOT, p))),
  'usage docPaths are real existing repo docs'
);

const featureArgs = [
  'triage',
  ...baseArgs,
  '--ticket-id',
  'e2e-feature-1',
  '--title',
  '希望支持按品牌导出采购趋势报表',
  '--body',
  '希望支持新增按品牌批量导出海外采购趋势报表的需求',
];
const feat1 = runCli(featureArgs);
assert(feat1.status === 0, 'feature_request triage exit 0');
assert(feat1.json?.lane === 'feature_request', 'routes to feature_request lane');
assert(feat1.json?.status === 'feature_pooled', 'feature persisted to feature pool');
assert(feat1.json?.featurePoolDeduplicated !== true, 'first feature pool insert not deduplicated');
const feat2 = runCli(featureArgs);
assert(feat2.status === 0, 'feature_request repeat triage exit 0');
assert(
  feat2.json?.featurePoolDeduplicated === true,
  'second identical feature pooled deduplicated'
);

const bugArgs = [
  'triage',
  ...baseArgs,
  '--ticket-id',
  'e2e-bug-1',
  '--title',
  '采购单详情页打不开报错 500',
  '--body',
  '打开采购单详情页直接白屏报错 500，库存数据也不对',
  '--labels',
  'bug',
];
const bug1 = runCli(bugArgs);
assert(bug1.status === 0, 'suspected_bug triage exit 0');
assert(bug1.json?.lane === 'suspected_bug', 'routes to suspected_bug lane');
assert(bug1.json?.status === 'awaiting_gate1_approval', 'bug stopped at awaiting_gate1_approval');
assert(bug1.json?.gate1Approved === false, 'not auto approved');
const hash1 = bug1.json?.rootCauseCard?.rootCauseHash || '';
assert(/^[a-f0-9]{64}$/i.test(hash1), 'rootCauseHash is 64-hex sha256');
assert(
  Array.isArray(bug1.json?.rootCauseCard?.candidateFiles) &&
    bug1.json.rootCauseCard.candidateFiles.every((p) => fs.existsSync(path.join(ROOT, p))),
  'root cause candidateFiles all exist in repo'
);

console.log('2) Gate 1 门控与失败状态落库');
const blocked = runCli(['fix', ...baseArgs, '--ticket-id', 'e2e-bug-1', '--max-retries', '1']);
assert(blocked.status === 2, 'unapproved fix exits with code 2 (Gate 1 precedence over AI config)');
assert(blocked.json?.outcome === 'blocked_gate1', 'unapproved fix returns blocked_gate1 JSON');
const statusBlocked = runCli(['status', ...baseArgs, '--ticket-id', 'e2e-bug-1']);
assert(
  statusBlocked.json?.gate?.approved === false,
  'status shows gate.approved=false before approval'
);

const approve = runCli([
  'approve',
  ...baseArgs,
  '--ticket-id',
  'e2e-bug-1',
  '--by',
  'E2E 测试负责人',
  '--note',
  '根因卡确认无误',
]);
assert(approve.status === 0 && approve.json?.ok === true, 'approve local gate succeeds');
const statusApproved = runCli(['status', ...baseArgs, '--ticket-id', 'e2e-bug-1']);
assert(
  statusApproved.json?.gate?.approved === true,
  'status shows gate.approved=true after approval'
);

const noAiFix = runCli(['fix', ...baseArgs, '--ticket-id', 'e2e-bug-1', '--max-retries', '1']);
assert(noAiFix.status === 4, 'approved fix without AI config exits with code 4');
assert(
  noAiFix.json?.outcome === 'config_error',
  'no-AI fix returns JSON outcome=config_error (valid JSON stdout)'
);
assert(
  noAiFix.json?.reasonCode === 'MISSING_GENERATOR_CALLBACKS',
  'reasonCode MISSING_GENERATOR_CALLBACKS'
);
const statusAfterConfigError = runCli(['status', ...baseArgs, '--ticket-id', 'e2e-bug-1']);
assert(
  statusAfterConfigError.json?.ticket?.status === 'config_error',
  'ticket status persisted as config_error (not stuck at fixing)'
);

console.log('3) 重跑分诊审批一致性');
const bugRepeat = runCli(bugArgs);
assert(
  bugRepeat.json?.rootCauseCard?.rootCauseHash === hash1,
  'same content rerun keeps identical rootCauseHash'
);
const statusRepeat = runCli(['status', ...baseArgs, '--ticket-id', 'e2e-bug-1']);
assert(
  statusRepeat.json?.ticket?.status !== 'awaiting_gate1_approval',
  'approved ticket status not downgraded by same-content rerun (post-rerun state)'
);
assert(
  bugRepeat.json?.status !== 'awaiting_gate1_approval',
  'rerun result does not force re-approval'
);
assert(
  statusRepeat.json?.gate?.approved === true,
  'approval remains valid after same-content rerun'
);

const bugChanged = runCli([
  'triage',
  ...baseArgs,
  '--ticket-id',
  'e2e-bug-1',
  '--title',
  '采购单详情页打不开报错 500（内容已变更）',
  '--body',
  '补充复现：导出按钮也报错，且跨店库存显示为 0',
  '--labels',
  'bug',
]);
assert(
  bugChanged.json?.rootCauseCard?.rootCauseHash &&
    bugChanged.json.rootCauseCard.rootCauseHash !== hash1,
  'changed content produces new rootCauseHash'
);
const statusChanged = runCli(['status', ...baseArgs, '--ticket-id', 'e2e-bug-1']);
assert(
  statusChanged.json?.gate?.approved === false,
  'old approval invalidated after card content change'
);

function getFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, host, () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

console.log('4) Webhook serve 端到端（真实 HTTP + HMAC）');
const noSecretPort = await getFreePort('127.0.0.1');
const noSecretServe = runCli(['serve', ...baseArgs, '--port', String(noSecretPort)]);
assert(noSecretServe.status === 1, 'serve without secret fails fast (exit 1)');
assert(noSecretServe.json?.reasonCode === 'MISSING_WEBHOOK_SECRET', 'serve fail-closed reasonCode');

const secret = 'e2e-webhook-secret-local-key';
const servePort = await getFreePort('127.0.0.1');
const serveChild = spawn(
  process.execPath,
  [CLI, 'serve', ...baseArgs, '--host', '127.0.0.1', '--port', String(servePort)],
  {
    cwd: ROOT,
    env: { ...cleanEnv, DEFECT_TRIAGE_WEBHOOK_SECRET: secret },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
);
let serveStdout = '';
serveChild.stdout.on('data', (d) => {
  serveStdout += String(d);
});
const sign = (body, s = secret) => crypto.createHmac('sha256', s).update(body).digest('hex');

async function waitServerReady() {
  for (let i = 0; i < 100; i += 1) {
    if (/"listening"\s*:\s*true/.test(serveStdout)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`webhook server not ready: ${serveStdout}`);
}
try {
  await waitServerReady();
  assert(/"listening"\s*:\s*true/.test(serveStdout), 'webhook server listening');

  const ghPayload = JSON.stringify({
    action: 'opened',
    repository: { full_name: 'test/repo' },
    issue: {
      number: 77,
      title: '订单详情页打不开报错 500 崩溃',
      body: '点击订单详情直接白屏报错 500',
      labels: [],
    },
    sender: { login: 'reporter' },
  });
  const ghHeaders = {
    'Content-Type': 'application/json',
    'x-hub-signature-256': `sha256=${sign(ghPayload)}`,
    'x-github-delivery': 'delivery-e2e-1',
  };
  const r1 = await fetch(`http://127.0.0.1:${servePort}/webhook/defect`, {
    method: 'POST',
    headers: ghHeaders,
    body: ghPayload,
  });
  const j1 = await r1.json();
  assert(r1.status === 200 && j1.ok === true, 'signed GitHub issue webhook accepted 200');
  assert(j1.duplicate === false, 'first delivery processed');
  assert(j1.ticketId === 'gh-test-repo-77', 'GitHub ticketId normalized (gh-test-repo-77)');
  assert(j1.result?.lane === 'suspected_bug', 'webhook onTicket ran real triage → suspected_bug');

  // 同 delivery 同 body 重投 → 幂等去重且不再执行 handler
  const r2 = await fetch(`http://127.0.0.1:${servePort}/webhook/defect`, {
    method: 'POST',
    headers: ghHeaders,
    body: ghPayload,
  });
  const j2 = await r2.json();
  assert(
    r2.status === 200 && j2.duplicate === true && !j2.result,
    'duplicate delivery deduplicated without handler'
  );

  // 篡改 body（不重签）→ 401
  const r3 = await fetch(`http://127.0.0.1:${servePort}/webhook/defect`, {
    method: 'POST',
    headers: { ...ghHeaders, 'x-github-delivery': 'delivery-e2e-tamper' },
    body: ghPayload.replace('500', '200'),
  });
  assert(r3.status === 401, 'tampered body rejected 401');

  // 超大 payload → 413
  const huge = JSON.stringify({
    action: 'opened',
    text: 'x'.repeat(300 * 1024),
    ticketId: 'huge-1',
  });
  const r4 = await fetch(`http://127.0.0.1:${servePort}/webhook/defect`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-defect-signature': sign(huge),
      'x-request-id': 'delivery-e2e-huge',
    },
    body: huge,
  });
  assert(r4.status === 413, 'oversized payload (>256KB) rejected 413');

  // 飞书 url_verification challenge（验签后返回）
  const feishuPayload = JSON.stringify({
    type: 'url_verification',
    challenge: 'challenge-e2e-123',
  });
  const r5 = await fetch(`http://127.0.0.1:${servePort}/webhook/defect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-lark-signature': sign(feishuPayload) },
    body: feishuPayload,
  });
  const j5 = await r5.json();
  assert(
    r5.status === 200 && j5.challenge === 'challenge-e2e-123',
    'Feishu url_verification echoes challenge after valid signature'
  );

  // 企业微信文本工单
  const wecomPayload = JSON.stringify({
    msgid: 'wecom-e2e-1',
    msgtype: 'text',
    text: { content: '希望支持新增批量导入供应商报价的功能建议' },
    from: { userid: 'u-e2e' },
  });
  const r6 = await fetch(`http://127.0.0.1:${servePort}/webhook/defect`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-defect-signature': sign(wecomPayload),
      'x-request-id': 'wecom-e2e-del-1',
    },
    body: wecomPayload,
  });
  const j6 = await r6.json();
  assert(
    r6.status === 200 && j6.ticketId === 'wecom-wecom-e2e-1',
    'WeCom text message adapted into ticket'
  );
  assert(j6.result?.lane === 'feature_request', 'WeCom ticket triaged to feature_request');
} finally {
  if (serveChild && serveChild.exitCode === null && serveChild.signalCode === null) {
    await new Promise((resolve) => {
      let settled = false;
      let killFallbackTimer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(termTimer);
        if (killFallbackTimer) clearTimeout(killFallbackTimer);
        resolve();
      };
      const termTimer = setTimeout(() => {
        try {
          serveChild.kill('SIGKILL');
        } catch {
          // ignore
        }
        // SIGKILL 兜底后继续等待 exit（最多 2s 兜底）再清理 tmpState
        killFallbackTimer = setTimeout(done, 2000);
      }, 3000);
      serveChild.once('exit', done);
      try {
        serveChild.kill('SIGTERM');
      } catch {
        done();
      }
    });
  }
  fs.rmSync(tmpState, { recursive: true, force: true });
}

console.log(`\nHITL CLI/Webhook E2E: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error('Failures:\n' + failures.map((f) => ' - ' + f).join('\n'));
  process.exit(1);
}
