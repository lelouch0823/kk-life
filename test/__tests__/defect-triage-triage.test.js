/**
 * test/__tests__/defect-triage-triage.test.js
 *
 * 子任务 3 测试：仓库静态索引、三路分诊（启发式 + AI 回退 + 防幻觉过滤）、
 * StateStore 安全与幂等、HTTP AI 客户端 SSRF 防护。
 * 全部临时目录位于 os.tmpdir() 并在测试后清理；零真实外网请求。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_DEDUP_TTL_MS,
  StateStore,
  hashObjectSha256,
  stableStringify,
} from '../../tools/defect-triage/state-store.mjs';
import { recordLocalApproval, verifyGate1Approval } from '../../tools/defect-triage/hitl-gates.mjs';
import {
  buildRepositoryIndex,
  filterExistingDocPaths,
  filterExistingPaths,
  formatIndexForPrompt,
} from '../../tools/defect-triage/repo-index.mjs';
import {
  TRIAGE_LANES,
  heuristicClassify,
  triageTicket,
} from '../../tools/defect-triage/triage.mjs';
import {
  assertSafeAiEndpoint,
  createHttpAiClient,
  extractJsonObjectOrArray,
} from '../../tools/defect-triage/ai-client.mjs';

// 直接使用原生 StateStore（根级 feature-pool.json / dedup.json 原生支持）
const TestableStateStore = StateStore;

const repoRoot = process.cwd();
const tempDirs = [];

function makeTempStateDir(prefix = 'kk-triage-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  }
});

describe('repo-index 静态索引与路径过滤', () => {
  it('扫描 routes/services/views/docs 非空且全部真实存在，扫描过程不写工作区', () => {
    const gitDiffBefore = execFileSync('git', ['diff', '--name-only'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    const index = buildRepositoryIndex(repoRoot);

    expect(index.counts.routes).toBe(index.routes.length);
    expect(index.counts.services).toBe(index.services.length);
    expect(index.counts.views).toBe(index.views.length);
    expect(index.counts.docs).toBe(index.docs.length);
    const hardCaps = { routes: 300, services: 200, views: 300, docs: 200 };
    for (const key of ['routes', 'services', 'views', 'docs']) {
      expect(index[key].length).toBeGreaterThan(0);
      expect(index[key].length).toBe(index.counts[key]);
      expect(index[key].length).toBeLessThanOrEqual(hardCaps[key]);
    }
    for (const r of index.routes) {
      expect(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).toContain(r.method);
      expect(r.file.startsWith('/')).toBe(false);
      expect(r.file.includes('..')).toBe(false);
      expect(fs.existsSync(path.resolve(repoRoot, r.file))).toBe(true);
    }
    for (const s of index.services) {
      expect(fs.existsSync(path.resolve(repoRoot, s.file))).toBe(true);
      expect(s.file).not.toContain('__tests__');
    }
    for (const v of index.views) {
      expect(fs.existsSync(path.resolve(repoRoot, v.file))).toBe(true);
    }
    for (const d of index.docs) {
      expect(d.path.endsWith('.md')).toBe(true);
      expect(fs.existsSync(path.resolve(repoRoot, d.path))).toBe(true);
      expect(typeof d.title).toBe('string');
    }

    const promptText = formatIndexForPrompt(index, 12000);
    expect(promptText.length).toBeLessThanOrEqual(12000);
    expect(promptText).toContain('Routes');
    expect(promptText).toContain('Docs');

    const gitDiffAfter = execFileSync('git', ['diff', '--name-only'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(gitDiffAfter).toBe(gitDiffBefore);
  });

  it('filterExistingPaths 与 filterExistingDocPaths 拦截越界、编造与非索引文件', () => {
    const realFile = 'package.json';
    const filtered = filterExistingPaths(
      ['../../etc/passwd', '/etc/passwd', 'no/such/file.js', realFile, realFile, '', 123],
      repoRoot
    );
    expect(filtered).toEqual([realFile]);

    const testFiles = filterExistingPaths(
      [realFile, 'test/__tests__/defect-triage-triage.test.js', 'tools/defect-triage/triage.mjs'],
      repoRoot,
      { onlyTestFiles: true }
    );
    expect(testFiles).toEqual(['test/__tests__/defect-triage-triage.test.js']);

    const index = buildRepositoryIndex(repoRoot);
    const indexedDoc = index.docs[0].path;
    // package.json 真实存在但不是 .md；编造文档不存在；真实但不在索引内的 .md 也拒绝
    let nonIndexedRealDoc = null;
    const archiveDir = path.resolve(repoRoot, 'docs/archive');
    const indexedSet = new Set(index.docs.map((d) => d.path));
    const scanForNonIndexed = (absDir) => {
      if (nonIndexedRealDoc || !fs.existsSync(absDir)) return;
      for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (nonIndexedRealDoc) break;
        const abs = path.join(absDir, entry.name);
        if (entry.isDirectory()) scanForNonIndexed(abs);
        else if (entry.isFile() && entry.name.endsWith('.md')) {
          const rel = path.relative(repoRoot, abs).split(path.sep).join('/');
          if (!indexedSet.has(rel)) {
            nonIndexedRealDoc = rel;
            break;
          }
        }
      }
    };
    scanForNonIndexed(archiveDir);

    const docInput = [
      'package.json',
      'docs/__ai_invented_doc__.md',
      indexedDoc,
      ...(nonIndexedRealDoc ? [nonIndexedRealDoc] : []),
    ];
    const validDocs = filterExistingDocPaths(docInput, repoRoot, index);
    expect(validDocs).toEqual([indexedDoc]);
  });
});

describe('StateStore 安全、自愈与幂等', () => {
  it('路径穿越 ticketId 不写出 stateDir，损坏 JSON 自愈为 null', () => {
    const parentDir = makeTempStateDir('kk-triage-parent-');
    const stateDir = path.join(parentDir, 'state');
    const store = new TestableStateStore({ stateDir });

    const saved = store.saveTicket({ ticketId: '../../evil-escape', title: 'escape-test' });
    expect(saved.ticketId).not.toContain('/');
    expect(fs.existsSync(path.join(stateDir, 'tickets', `${saved.ticketId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(parentDir, 'evil-escape.json'))).toBe(false);
    expect(fs.existsSync(path.resolve(stateDir, '../../evil-escape.json'))).toBe(false);
    expect(store.getTicket('../../evil-escape')?.title).toBe('escape-test');

    // 手动损坏 ticket JSON
    fs.writeFileSync(path.join(stateDir, 'tickets', 'corrupt-one.json'), '{bad json', 'utf8');
    expect(store.getTicket('corrupt-one')).toBeNull();
  });

  it('需求池按 ticketId 幂等 upsert，dedup TTL 过期后可再次进入', () => {
    const stateDir = makeTempStateDir();
    const store = new TestableStateStore({ stateDir, dedupTtlMs: DEFAULT_DEDUP_TTL_MS });

    const first = store.upsertFeaturePoolItem({
      id: 'feat-1',
      ticketId: 'feat-1',
      title: '需求 A',
    });
    const second = store.upsertFeaturePoolItem({
      id: 'feat-1',
      ticketId: 'feat-1',
      title: '需求 A 更新',
    });
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.total).toBe(1);
    const pool = JSON.parse(fs.readFileSync(path.join(stateDir, 'feature-pool.json'), 'utf8'));
    expect(pool).toHaveLength(1);

    const t0 = 1_700_000_000_000;
    expect(store.isDuplicate('delivery-1', t0)).toBe(false);
    expect(store.isDuplicate('delivery-1', t0 + 60_000)).toBe(true);
    expect(store.isDuplicate('delivery-1', t0 + DEFAULT_DEDUP_TTL_MS + 1)).toBe(false);
  });
});

describe('三路分诊启发式与状态落库', () => {
  it('导出 TRIAGE_LANES 冻结数组且 heuristicClassify 准确分路', () => {
    expect(Object.isFrozen(TRIAGE_LANES)).toBe(true);
    expect([...TRIAGE_LANES].sort()).toEqual(
      ['feature_request', 'suspected_bug', 'usage_inquiry'].sort()
    );
    // Bug 信号优先于需求词
    const mixed = heuristicClassify({ title: '希望支持导出但当前导出报错失败' });
    expect(mixed.lane).toBe('suspected_bug');
  });

  it('suspected_bug：生成哈希根因卡并停在 Gate 1 审批前', async () => {
    const stateStore = new TestableStateStore({ stateDir: makeTempStateDir() });
    const index = buildRepositoryIndex(repoRoot);
    const res = await triageTicket({
      ticket: {
        ticketId: 'bug-purchase-500',
        title: '采购单详情页打不开报错 500',
        body: '点开详情就报错',
      },
      repoRoot,
      stateStore,
      repoIndex: index,
      nowMs: 1_700_000_123_456,
    });

    expect(res.lane).toBe('suspected_bug');
    expect(res.status).toBe('awaiting_gate1_approval');
    expect(res.gate1Approved).toBe(false);
    expect(res.rootCauseCard.rootCauseHash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.rootCauseCard.createdAt).toBe(1_700_000_123_456);
    expect(res.rootCauseCard.callChain.length).toBeGreaterThan(0);
    expect(res.rootCauseCard.reproductionHypothesis.length).toBeGreaterThan(0);
    expect(res.candidateFiles.length).toBeGreaterThan(0);
    for (const f of [...res.candidateFiles, ...res.rootCauseCard.suggestedTestFiles]) {
      expect(fs.existsSync(path.resolve(repoRoot, f))).toBe(true);
    }
    for (const t of res.rootCauseCard.suggestedTestFiles) {
      expect(/\.(test|spec)\.|__tests__|^test\//.test(t)).toBe(true);
    }

    const savedCard = stateStore.getCard('bug-purchase-500');
    expect(savedCard).not.toBeNull();
    expect(savedCard.rootCauseHash).toBe(res.rootCauseCard.rootCauseHash);
    expect(stateStore.getTicket('bug-purchase-500').status).toBe('awaiting_gate1_approval');

    const highRisk = await triageTicket({
      ticket: {
        ticketId: 'bug-cost-leak',
        title: '导出时库存成本泄露，属于严重数据泄露问题',
        body: '成本字段被外部看到',
      },
      repoRoot,
      stateStore,
      repoIndex: index,
    });
    expect(highRisk.lane).toBe('suspected_bug');
    expect(highRisk.rootCauseCard.riskLevel).toBe('high');
  });

  it('feature_request：归档需求池且重复分诊幂等去重', async () => {
    const stateDir = makeTempStateDir();
    const stateStore = new TestableStateStore({ stateDir });
    const ticket = {
      ticketId: 'feat-brand-export',
      title: '希望支持按品牌批量导出海外采购趋势报表（新需求）',
      body: '业务希望新增按品牌维度汇总导出的能力',
      labels: ['业务反馈'],
    };

    const first = await triageTicket({ ticket, repoRoot, stateStore });
    expect(first.lane).toBe('feature_request');
    expect(first.status).toBe('feature_pooled');
    expect(first.featurePoolDeduplicated).toBe(false);
    expect(first.featureSpec.labels).toContain('enhancement');
    expect(first.featureSpec.labels).toContain('业务反馈');
    expect(first.featureSpec.acceptanceCriteria.length).toBeGreaterThan(0);
    expect(stateStore.getTicket('feat-brand-export').status).toBe('feature_pooled');

    const second = await triageTicket({ ticket, repoRoot, stateStore });
    expect(second.lane).toBe('feature_request');
    expect(second.featurePoolDeduplicated).toBe(true);
    const pool = JSON.parse(fs.readFileSync(path.join(stateDir, 'feature-pool.json'), 'utf8'));
    expect(pool).toHaveLength(1);
  });

  it('usage_inquiry：返回非空回复且引用真实索引文档', async () => {
    const stateStore = new TestableStateStore({ stateDir: makeTempStateDir() });
    const index = buildRepositoryIndex(repoRoot);
    const res = await triageTicket({
      ticket: {
        ticketId: 'usage-space-pwd',
        title: '请问如何给客户共享空间设置访问密码？',
        body: '想给客户空间加个访问密码怎么弄',
      },
      repoRoot,
      stateStore,
      repoIndex: index,
    });

    expect(res.lane).toBe('usage_inquiry');
    expect(res.status).toBe('replied');
    expect(typeof res.reply).toBe('string');
    expect(res.reply.length).toBeGreaterThan(0);
    expect(res.docPaths.length).toBeGreaterThanOrEqual(1);
    const docSet = new Set(index.docs.map((d) => d.path));
    for (const p of res.docPaths) {
      expect(p.endsWith('.md')).toBe(true);
      expect(docSet.has(p)).toBe(true);
      expect(fs.existsSync(path.resolve(repoRoot, p))).toBe(true);
    }
    expect(stateStore.getTicket('usage-space-pwd').status).toBe('replied');
  });

  it('无 stateStore 且无 stateDir 时 fail-closed 抛错；支持传 stateDir 自动创建', async () => {
    await expect(
      triageTicket({ ticket: { ticketId: 'no-store', title: 'test' }, repoRoot })
    ).rejects.toThrow();

    const dir = makeTempStateDir();
    const res = await triageTicket({
      ticket: { title: '如何导出采购单？' },
      repoRoot,
      stateDir: dir,
    });
    expect(res.ticketId).toMatch(/^auto-/);
    expect(res.lane).toBe('usage_inquiry');
  });
});

describe('AI 分诊采纳、防幻觉过滤与静默回退', () => {
  it('AI 返回合法 lane 与带围栏 JSON 时采纳 AI 结果，但编造路径被过滤', async () => {
    const stateStore = new TestableStateStore({ stateDir: makeTempStateDir() });
    const realRouteFile = buildRepositoryIndex(repoRoot).routes[0].file;
    const aiPayload = {
      lane: 'feature_request',
      summary: 'AI 判定为批量导出增强需求',
      candidateFiles: ['/fake/path.js', '../../outside.js', 'docs/FAKE_NO.md', realRouteFile],
      docPaths: ['docs/AI_INVENTED.md', realRouteFile],
      featureSpec: { title: 'AI 优化标题', acceptanceCriteria: ['AC 1'] },
    };
    const aiClient = async () =>
      `以下是分析结果：\n\`\`\`json\n${JSON.stringify(aiPayload)}\n\`\`\``;

    const res = await triageTicket({
      ticket: { ticketId: 'ai-feat-1', title: '报错但 AI 判为需求', body: '页面报错' },
      repoRoot,
      stateStore,
      aiClient,
    });

    expect(res.lane).toBe('feature_request');
    expect(res.usedFallback).toBe(false);
    expect(res.featureSpec.title).toBe('AI 优化标题');
    expect(res.candidateFiles).not.toContain('/fake/path.js');
    expect(res.candidateFiles).toContain(realRouteFile);
    expect(res.droppedUnverifiedPaths).toBeGreaterThanOrEqual(1);
  });

  it('AI 抛错、非 JSON、非法 lane、超时均静默回退启发式', async () => {
    const ticket = { ticketId: 'ai-fallback-bug', title: '采购单详情页打不开报错 500' };

    for (const aiClient of [
      async () => {
        throw new Error('network down');
      },
      async () => '完全不是 JSON 的普通回复',
      async () => JSON.stringify({ lane: 'not_a_valid_lane', summary: 'x' }),
    ]) {
      const stateStore = new TestableStateStore({ stateDir: makeTempStateDir() });
      const res = await triageTicket({ ticket, repoRoot, stateStore, aiClient });
      expect(res.lane).toBe('suspected_bug');
      expect(res.usedFallback).toBe(true);
      expect(res.status).toBe('awaiting_gate1_approval');
    }

    // 超时回退：aiClient 监听 signal abort 后 reject
    const timeoutStore = new TestableStateStore({ stateDir: makeTempStateDir() });
    const timeoutAiClient = (_messages, { signal } = {}) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('aborted'));
          return;
        }
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve('{}');
        }, 5000);
        function onAbort() {
          clearTimeout(t);
          reject(new Error('aborted'));
        }
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    const start = Date.now();
    const timeoutRes = await triageTicket({
      ticket,
      repoRoot,
      stateStore: timeoutStore,
      aiClient: timeoutAiClient,
      timeoutMs: 30,
    });
    expect(Date.now() - start).toBeLessThan(2000);
    expect(timeoutRes.lane).toBe('suspected_bug');
    expect(timeoutRes.usedFallback).toBe(true);
  });
});

describe('HTTP AI 客户端与 SSRF 防护', () => {
  it('assertSafeAiEndpoint 拒绝内网/回环/userinfo/非 HTTPS，放行合法 https 域名', () => {
    const badUrls = [
      'http://127.0.0.1/v1',
      'http://169.254.169.254/latest/meta-data',
      'https://localhost/v1',
      'https://foo.internal/v1',
      'https://user:pass@api.example.com/v1',
      'https://10.1.2.3/v1',
      'https://192.168.1.10/v1',
      'https://172.16.0.1/v1',
      'https://172.31.255.1/v1',
      'https://my-service/v1',
      'https://[::1]/v1',
      'https://[fd12::1]/v1',
      'https://[fe90::1]/v1',
      'https://[febf::1]/v1',
      'https://[::ffff:7f00:1]/v1',
      'https://[::ffff:a00:1]/v1',
      'https://[::ffff:c0a8:101]/v1',
      'https://100.64.0.1/v1',
      'https://100.127.255.254/v1',
      'https://[64:ff9b::7f00:1]/v1',
      'https://[64:ff9b::1]/v1',
      'https://[::7f00:1]/v1',
      'https://[::a00:1]/v1',
      'https://[::c0a8:101]/v1',
      'https://0x7f000001/v1',
      'https://127.1/v1',
      'https://printer.local/v1',
      'not a url',
    ];
    for (const u of badUrls) {
      expect(() => assertSafeAiEndpoint(u)).toThrow();
    }
    expect(assertSafeAiEndpoint('https://api.openai.com/v1/')).toBe('https://api.openai.com/v1');
    expect(assertSafeAiEndpoint('https://172.32.0.1/v1')).toBe('https://172.32.0.1/v1');
  });

  it('createHttpAiClient 发送 manual redirect 与 Bearer 头并解析 content，HTTP 500 不泄露密钥', async () => {
    const secretKey = 'sk-super-secret-test-key';
    let capturedUrl = null;
    let capturedInit = null;
    const stubFetch = async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return {
        status: 200,
        ok: true,
        json: async () => ({ choices: [{ message: { content: 'AI 回复内容' } }] }),
      };
    };

    const client = createHttpAiClient({
      apiKey: secretKey,
      apiUrl: 'https://api.example.com/v1',
      model: 'test-model',
      fetchImpl: stubFetch,
    });
    const out = await client([{ role: 'user', content: 'hi' }]);
    expect(out).toBe('AI 回复内容');
    expect(capturedUrl).toBe('https://api.example.com/v1/chat/completions');
    expect(capturedInit.redirect).toBe('manual');
    expect(capturedInit.headers.Authorization).toBe(`Bearer ${secretKey}`);
    expect(capturedInit.method).toBe('POST');

    const failClient = createHttpAiClient({
      apiKey: secretKey,
      apiUrl: 'https://api.example.com/v1',
      model: 'test-model',
      fetchImpl: async () => ({
        status: 500,
        ok: false,
        body: { cancel: async () => {} },
        json: async () => ({ error: `upstream leaked ${secretKey}` }),
      }),
    });
    let caught = null;
    try {
      await failClient([{ role: 'user', content: 'hi' }]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toBe('AI_HTTP_500');
    expect(caught.message).not.toContain(secretKey);

    const unconfigured = createHttpAiClient({});
    await expect(unconfigured([])).rejects.toThrow('AI_CLIENT_NOT_CONFIGURED');
  });

  it('extractJsonObjectOrArray 支持裸 JSON、围栏与夹杂文本', () => {
    expect(extractJsonObjectOrArray('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(extractJsonObjectOrArray('prefix ```json\n[1,2]\n``` suffix')).toEqual({
      ok: true,
      value: [1, 2],
    });
    expect(extractJsonObjectOrArray('说明文字 {"lane":"usage_inquiry"} 结束')).toEqual({
      ok: true,
      value: { lane: 'usage_inquiry' },
    });
    expect(extractJsonObjectOrArray('no json here').ok).toBe(false);
  });
});

describe('stableStringify 与 JSON 落盘回读哈希一致性回归', () => {
  it('undefined 字段/数组项与 JSON.stringify 语义一致，saveCard→getCard 回读后审批仍通过', () => {
    const withUndefined = {
      b: 2,
      a: undefined,
      arr: [1, undefined, 3],
      nested: { x: undefined, y: 1 },
    };
    const roundTripped = JSON.parse(JSON.stringify(withUndefined));
    expect(stableStringify(withUndefined)).toBe(stableStringify(roundTripped));
    expect(stableStringify(withUndefined)).toBe('{"arr":[1,null,3],"b":2,"nested":{"y":1}}');
    expect(hashObjectSha256(withUndefined)).toBe(hashObjectSha256(roundTripped));

    const stateDir = makeTempStateDir('kk-hash-rt-');
    const store = new StateStore({ stateDir });
    const cardBase = {
      ticketId: 'hash-rt-bug-1',
      title: '含可选 undefined 字段的根因卡',
      summary: '验证落盘读回哈希不变',
      optionalNote: undefined,
      suggestedTestFiles: undefined,
      createdAt: Date.now() - 1000,
    };
    const card = { ...cardBase, rootCauseHash: hashObjectSha256(cardBase) };
    store.saveCard(card);
    const reloaded = store.getCard(card.ticketId);
    expect(reloaded).not.toHaveProperty('optionalNote');

    const approval = recordLocalApproval({
      stateStore: store,
      rootCauseCard: reloaded,
      approvedBy: 'real-human-dev',
    });
    expect(approval.ok).toBe(true);
    const gate = verifyGate1Approval({
      ticketId: card.ticketId,
      rootCauseCard: reloaded,
      stateStore: store,
    });
    expect(gate.approved).toBe(true);

    // 标签路径（新 store 无本地审批文件）回读后同样通过
    const store2 = new StateStore({ stateDir: makeTempStateDir('kk-hash-rt2-') });
    store2.saveCard(card);
    const reloaded2 = store2.getCard(card.ticketId);
    const labelGate = verifyGate1Approval({
      ticketId: card.ticketId,
      rootCauseCard: reloaded2,
      labels: ['hitl:approved-fix'],
      labelActor: 'human-reviewer',
      labelAppliedAt: card.createdAt + 500,
      stateStore: store2,
    });
    expect(labelGate.approved).toBe(true);
  });

  it('原生 StateStore（无子类桥接）upsertFeaturePoolItem 与 isDuplicate 正常工作', () => {
    const store = new StateStore({ stateDir: makeTempStateDir('kk-native-store-') });
    expect(store.upsertFeaturePoolItem({ id: 'n1', ticketId: 'n1' }).deduplicated).toBe(false);
    expect(store.upsertFeaturePoolItem({ id: 'n1', ticketId: 'n1' }).deduplicated).toBe(true);
    expect(store.isDuplicate('native-dedup-key')).toBe(false);
    expect(store.isDuplicate('native-dedup-key')).toBe(true);
  });
});
