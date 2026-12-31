/**
 * tools/defect-triage/triage.mjs
 *
 * 跨部门 AI 三路分诊器（操作咨询 / 新需求 / 疑似 Bug）：
 * - AI 优先 + 离线确定性启发式兜底（超时/异常/非法 JSON 静默降级）；
 * - 所有引用文件与文档路径均经代码级真实性与索引白名单过滤（防幻觉）；
 * - suspected_bug 只生成根因卡并停在 Gate 1（awaiting_gate1_approval），绝不进入修复。
 */

import fs from 'node:fs';
import path from 'node:path';

import { StateStore, hashObjectSha256 } from './state-store.mjs';
import {
  buildRepositoryIndex,
  filterExistingDocPaths,
  filterExistingPaths,
  formatIndexForPrompt,
} from './repo-index.mjs';
import { extractJsonObjectOrArray } from './ai-client.mjs';
import { withAbortTimeout } from './async-utils.mjs';
import { isProtectedPath } from './protected-paths.mjs';
import { TICKET_STATUS } from './ticket-status.mjs';

export const TRIAGE_LANES = Object.freeze(['usage_inquiry', 'feature_request', 'suspected_bug']);

const BUG_SIGNALS = Object.freeze([
  '报错',
  '异常',
  '崩溃',
  '白屏',
  '打不开',
  '不生效',
  '失败',
  '错误',
  '无法提交',
  '无法保存',
  '无法下单',
  '库存不准',
  '串号',
  '泄露',
  'bug',
  'error',
  'exception',
  'crash',
  'broken',
  '500',
  'stack trace',
]);

const FEATURE_SIGNALS = Object.freeze([
  '建议新增',
  '希望支持',
  '能不能增加',
  '新需求',
  '加个功能',
  '需求建议',
  'feature request',
  'enhancement',
  'please add',
  'wish',
]);

const HIGH_RISK_REGEX =
  /库存|金额|成本|价格|支付|权限|审批|删除|导出成本|supplier|cost|inventory|payment/i;

// 中文业务关键词 → 代码路由/服务/组件英文片段映射（可解释检索）
const KEYWORD_ROUTE_MAP = Object.freeze({
  订单: ['order', 'orders'],
  采购: ['purchase', 'procurement'],
  库存: ['inventory', 'stock'],
  门店: ['store', 'shop'],
  登录: ['login', 'auth', 'session'],
  权限: ['permission', 'authz', 'role'],
  报表: ['report', 'stats', 'analytics'],
  导出: ['export', 'report'],
  客户: ['customer', 'customers'],
  共享空间: ['space', 'album', 'share'],
  共享: ['share', 'space', 'album'],
  空间: ['space', 'album'],
  密码: ['password', 'credential'],
  相册: ['album', 'photo'],
  商品: ['goods', 'product'],
  支付: ['payment', 'pay'],
  成本: ['cost'],
  供应商: ['supplier'],
  品牌: ['brand', 'category'],
  用户: ['user', 'member'],
  设置: ['setting', 'config'],
  上传: ['upload', 'file'],
  图片: ['image', 'photo', 'file'],
});

const EN_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'please',
  'from',
  'have',
  'are',
  'not',
  'but',
  'can',
]);

function normalizeLabels(labels) {
  if (!Array.isArray(labels)) return [];
  return labels
    .map((l) => (typeof l === 'string' ? l : String(l?.name || '')))
    .map((s) => s.trim().slice(0, 80))
    .filter(Boolean)
    .slice(0, 20);
}

function computeRiskLevel(text) {
  return HIGH_RISK_REGEX.test(text) ? 'high' : 'medium';
}

function extractSearchTerms(text) {
  const lower = String(text || '').toLowerCase();
  const terms = new Set();
  const enWords = lower.match(/[a-z]{3,}/g) || [];
  for (const w of enWords) {
    if (!EN_STOPWORDS.has(w)) terms.add(w);
  }
  for (const [cn, enList] of Object.entries(KEYWORD_ROUTE_MAP)) {
    if (String(text).includes(cn)) {
      terms.add(cn.toLowerCase());
      for (const en of enList) terms.add(en.toLowerCase());
    }
  }
  return [...terms];
}

function scoreHaystack(haystack, terms) {
  let score = 0;
  for (const term of terms) {
    if (term && haystack.includes(term)) {
      score += term.length >= 4 ? 2 : 1;
    }
  }
  return score;
}

function rankMatches(items, getHaystack, terms, limit) {
  if (!Array.isArray(items) || items.length === 0) return [];
  if (terms.length === 0) return [];
  return items
    .map((item, idx) => ({
      item,
      idx,
      score: scoreHaystack(getHaystack(item).toLowerCase(), terms),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, limit)
    .map((entry) => entry.item);
}

function findTestCandidates(repoRoot, terms) {
  if (!repoRoot || terms.length === 0) return [];
  const candidates = [];
  for (const dir of ['test/__tests__', 'test']) {
    try {
      const absDir = path.resolve(repoRoot, dir);
      const entries = fs.readdirSync(absDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !/\.(?:test|spec)\./i.test(entry.name)) continue;
        candidates.push(`${dir}/${entry.name}`);
      }
    } catch {
      // 目录不存在忽略
    }
  }
  return rankMatches(candidates, (p) => p, terms, 10).slice(0, 5);
}

export function heuristicClassify(
  ticket = {},
  repoIndex = { routes: [], services: [], views: [], docs: [] }
) {
  const index = {
    routes: Array.isArray(repoIndex?.routes) ? repoIndex.routes : [],
    services: Array.isArray(repoIndex?.services) ? repoIndex.services : [],
    views: Array.isArray(repoIndex?.views) ? repoIndex.views : [],
    docs: Array.isArray(repoIndex?.docs) ? repoIndex.docs : [],
  };
  const text = `${ticket.title || ''} ${ticket.body || ''}`.trim();
  const lowerText = text.toLowerCase();
  const labels = normalizeLabels(ticket.labels);

  const hasLabelBug = labels.some((l) => /bug/i.test(l));
  const hasTextBug = BUG_SIGNALS.some((s) => lowerText.includes(s));
  const hasFeatureLabel = labels.some((l) => /enhancement|feature|需求/i.test(l));
  const hasFeatureText = FEATURE_SIGNALS.some((s) => lowerText.includes(s));

  let lane;
  let riskLevel;
  if (hasLabelBug || hasTextBug) {
    lane = 'suspected_bug';
    riskLevel = computeRiskLevel(text);
  } else if (hasFeatureLabel || hasFeatureText) {
    lane = 'feature_request';
  } else {
    lane = 'usage_inquiry';
  }

  const shortTitle = String(ticket.title || text || '未命名工单').slice(0, 100);
  const summary = `[${lane}] ${shortTitle}`;

  // 关键词关联检索索引项
  const terms = extractSearchTerms(text);
  const matchedRoutes = rankMatches(index.routes, (r) => `${r.path} ${r.file}`, terms, 6);
  const matchedServices = rankMatches(index.services, (s) => `${s.name} ${s.file}`, terms, 6);
  const matchedViews = rankMatches(index.views, (v) => `${v.name} ${v.file}`, terms, 6);

  const rawCandidateFiles = [];
  const pushFile = (f) => {
    if (f && !isProtectedPath(f) && !rawCandidateFiles.includes(f)) rawCandidateFiles.push(f);
  };
  // 交错挑选路由/服务/视图，避免单一维度垄断
  const maxGroup = Math.max(matchedRoutes.length, matchedServices.length, matchedViews.length);
  for (let i = 0; i < maxGroup && rawCandidateFiles.length < 5; i += 1) {
    if (matchedRoutes[i]) pushFile(matchedRoutes[i].file);
    if (matchedServices[i]) pushFile(matchedServices[i].file);
    if (matchedViews[i]) pushFile(matchedViews[i].file);
  }
  const candidateFiles = rawCandidateFiles.slice(0, 5);

  const scoredDocs = rankMatches(index.docs, (d) => `${d.path} ${d.title}`, terms, 5).map(
    (d) => d.path
  );

  let relatedDocPaths = scoredDocs;
  if (lane === 'usage_inquiry' && relatedDocPaths.length === 0) {
    // 优先根 README 与 docs 入口文档兜底
    const preferred = index.docs
      .filter((d) => /(^|\/)(README|index)\.md$/i.test(d.path) || d.path === 'README.md')
      .map((d) => d.path);
    relatedDocPaths = [...preferred, ...index.docs.slice(0, 2).map((d) => d.path)].slice(0, 2);
  }

  const result = {
    lane,
    summary,
    confidence: 0.8,
    candidateFiles,
    relatedDocPaths: relatedDocPaths.slice(0, 5),
  };

  if (lane === 'usage_inquiry') {
    result.reply =
      `您好！关于「${shortTitle}」的使用咨询，建议先参考下方列出的仓库内相关手册与说明文档，` +
      `按文档步骤在对应功能页面操作。若仍有疑问，请补充具体操作入口与页面截图，我们会进一步协助。`;
  } else if (lane === 'feature_request') {
    result.featureSpec = {
      title: String(ticket.title || '新需求').slice(0, 120),
      summary: String(ticket.body || ticket.title || '').slice(0, 500),
      background: String(ticket.body || ticket.title || '').slice(0, 1000),
      acceptanceCriteria: [
        '需求边界与验收口径明确',
        '核心流程在相关页面/接口可用',
        '通过相关门禁测试',
      ],
    };
  } else {
    result.riskLevel = riskLevel;
    result.rootCauseCard = {
      callChain:
        candidateFiles.length > 0
          ? [...candidateFiles.slice(0, 3), '业务处理链路（待人工确认具体调用栈）']
          : ['用户反馈入口', '相关业务接口（待定位）'],
      reproductionHypothesis: `根据反馈「${shortTitle}」，怀疑在相关业务操作或接口处理环节触发异常（如 ${String(
        ticket.body || ticket.title || ''
      ).slice(0, 120)}），需按业务路径复现验证。`,
      riskLevel,
      riskReasons: [
        riskLevel === 'high'
          ? '涉及库存/成本/金额/权限等敏感业务域，影响面较高'
          : '影响业务功能正常使用，需评估影响范围',
      ],
    };
  }

  return result;
}

function buildTriagePromptMessages(ticket, index) {
  const labels = normalizeLabels(ticket.labels);
  const systemContent = [
    '你是跨部门工单三路分诊器。只能把工单分到以下三个 lane 之一：',
    '1. usage_inquiry：操作咨询/使用疑问；',
    '2. feature_request：新功能/增强需求建议；',
    '3. suspected_bug：功能报错、异常、数据错误或疑似缺陷（明确 Bug 信号优先于模糊需求词）。',
    '严格只依据给定的仓库索引（Routes/Services/Views/Docs）进行分析，严禁编造索引之外的任何文件或文档路径。',
    '只输出一个 JSON 对象，字段：lane（必填，三选一）、summary（字符串）、reply（usage_inquiry 时填写）、',
    'docPaths（文档相对路径字符串数组）、candidateFiles（相关代码文件相对路径字符串数组）、',
    'featureSpec（feature_request 时含 title/summary/background/acceptanceCriteria 字段的对象）、',
    'rootCauseCard（suspected_bug 时含 candidateFiles/callChain/reproductionHypothesis/riskLevel/riskReasons/suggestedTestFiles/recommendedFixScope 字段的对象）。',
  ].join('\n');

  const userContent = [
    `工单标题：${String(ticket.title || '').slice(0, 300)}`,
    `工单正文：${String(ticket.body || '').slice(0, 20000)}`,
    `标签：${labels.join(', ') || '无'}`,
    '',
    '仓库静态索引如下：',
    formatIndexForPrompt(index),
  ].join('\n');

  return [
    { role: 'system', content: systemContent },
    { role: 'user', content: userContent },
  ];
}

function asStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v ?? '').trim()).filter(Boolean);
}

function ensureStringArray(value, fallback) {
  const arr = asStringArray(value);
  return arr.length > 0 ? arr : fallback;
}

function upsertFeaturePoolSafe(store, item) {
  return store.upsertFeaturePoolItem(item);
}

const CARD_BUSINESS_KEYS = Object.freeze([
  'ticketId',
  'title',
  'summary',
  'candidateFiles',
  'callChain',
  'reproductionHypothesis',
  'riskLevel',
  'riskReasons',
  'suggestedTestFiles',
  'recommendedFixScope',
]);

export async function triageTicket({
  ticket = {},
  repoRoot,
  stateStore,
  stateDir,
  repoIndex = null,
  aiClient = null,
  timeoutMs = 15000,
  nowMs = Date.now(),
  signal = null,
  deps = {},
} = {}) {
  const store =
    stateStore ||
    (stateDir
      ? new StateStore({ stateDir })
      : (() => {
          throw new Error('triageTicket requires stateStore or stateDir');
        })());

  const root = repoRoot || process.cwd();
  const normalizedTicket = {
    ...ticket,
    title: String(ticket?.title ?? '').slice(0, 300),
    body: String(ticket?.body ?? '').slice(0, 20000),
    labels: normalizeLabels(ticket?.labels),
  };
  if (!normalizedTicket.ticketId) {
    normalizedTicket.ticketId = 'auto-' + hashObjectSha256(ticket).slice(0, 12);
  }
  normalizedTicket.ticketId = String(normalizedTicket.ticketId);
  const ticketId = normalizedTicket.ticketId;

  // 工单先落库
  const existingTicket = store.getTicket(ticketId);
  if (
    !existingTicket ||
    existingTicket.title !== normalizedTicket.title ||
    existingTicket.body !== normalizedTicket.body
  ) {
    store.saveTicket({
      ...normalizedTicket,
      status: normalizedTicket.status || TICKET_STATUS.RECEIVED,
    });
  }

  const index = repoIndex || buildRepositoryIndex(root);
  const base = heuristicClassify(normalizedTicket, index);

  // AI 分诊（带硬超时与外部 AbortSignal，任何异常静默回退启发式）
  let aiResult = null;
  let usedFallback = true;
  if (typeof aiClient === 'function' && !signal?.aborted) {
    try {
      const budgetMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 15000;
      const raw = await withAbortTimeout(
        ({ signal: timeoutSig }) => {
          let combined = timeoutSig;
          if (signal && typeof AbortSignal.any === 'function') {
            combined = AbortSignal.any([signal, timeoutSig]);
          } else if (signal) {
            combined = signal;
          }
          return aiClient(buildTriagePromptMessages(normalizedTicket, index), {
            signal: combined,
            timeoutMs: budgetMs,
          });
        },
        budgetMs,
        'triage ai'
      );
      const content = typeof raw === 'string' ? raw : String(raw?.content ?? '');
      const extracted = extractJsonObjectOrArray(content);
      if (
        extracted.ok &&
        extracted.value &&
        !Array.isArray(extracted.value) &&
        TRIAGE_LANES.includes(extracted.value.lane)
      ) {
        aiResult = extracted.value;
        usedFallback = false;
      }
    } catch {
      aiResult = null;
      usedFallback = true;
    }
  }

  const lane = aiResult ? aiResult.lane : base.lane;
  const summary = String(aiResult?.summary || base.summary || '').trim();

  // 代码级防幻觉过滤（无论 AI 还是启发式都执行）
  const rawDocs = aiResult
    ? Array.isArray(aiResult.docPaths)
      ? aiResult.docPaths
      : []
    : base.relatedDocPaths || [];
  const rawDocFiltered = filterExistingDocPaths(rawDocs, root, index);
  let docPaths = rawDocFiltered;
  if (lane === 'usage_inquiry' && docPaths.length === 0) {
    docPaths = filterExistingDocPaths(base.relatedDocPaths, root, index);
  }

  const rawFiles = aiResult
    ? [
        ...(Array.isArray(aiResult.candidateFiles) ? aiResult.candidateFiles : []),
        ...(Array.isArray(aiResult.rootCauseCard?.candidateFiles)
          ? aiResult.rootCauseCard.candidateFiles
          : []),
      ]
    : base.candidateFiles || [];
  let candidateFiles = filterExistingPaths(rawFiles, root, { maxItems: 8 }).filter(
    (p) => !isProtectedPath(p)
  );
  if (candidateFiles.length === 0 && aiResult) {
    candidateFiles = filterExistingPaths(base.candidateFiles || [], root, { maxItems: 8 }).filter(
      (p) => !isProtectedPath(p)
    );
  }

  const rcInput =
    aiResult?.rootCauseCard && typeof aiResult.rootCauseCard === 'object'
      ? aiResult.rootCauseCard
      : {};
  const rawTests = [
    ...asStringArray(rcInput.suggestedTestFiles),
    ...(lane === 'suspected_bug'
      ? findTestCandidates(
          root,
          extractSearchTerms(`${normalizedTicket.title || ''} ${normalizedTicket.body || ''}`)
        )
      : []),
  ];
  const suggestedTestFiles = filterExistingPaths(rawTests, root, {
    maxItems: 5,
    onlyTestFiles: true,
  }).filter((p) => !isProtectedPath(p));

  const droppedUnverifiedPaths =
    Math.max(0, (Array.isArray(rawFiles) ? rawFiles.length : 0) - candidateFiles.length) +
    Math.max(0, (Array.isArray(rawDocs) ? rawDocs.length : 0) - rawDocFiltered.length);

  if (lane === 'usage_inquiry') {
    let reply =
      aiResult && typeof aiResult.reply === 'string' && aiResult.reply.trim()
        ? aiResult.reply.trim()
        : base.reply || `您好！关于「${normalizedTicket.title || ''}」的咨询，请参考相关使用文档：`;
    if (docPaths.length > 0 && !docPaths.every((p) => reply.includes(p))) {
      reply = `${reply}\n\n参考文档：${docPaths.join('、')}`;
    }
    store.updateTicketStatus(ticketId, TICKET_STATUS.REPLIED, { lane, docPaths, reply });
    return {
      lane,
      ticketId,
      status: TICKET_STATUS.REPLIED,
      reply,
      docPaths,
      candidateFiles,
      usedFallback,
      droppedUnverifiedPaths,
    };
  }

  if (lane === 'feature_request') {
    const aiSpec =
      aiResult?.featureSpec && typeof aiResult.featureSpec === 'object'
        ? aiResult.featureSpec
        : base.featureSpec || {};
    const labels = [...new Set([...normalizeLabels(normalizedTicket.labels), 'enhancement'])];
    const spec = {
      title: String(aiSpec.title || normalizedTicket.title || '新需求').slice(0, 120),
      summary: String(aiSpec.summary || summary || normalizedTicket.body || '').slice(0, 1000),
      background: String(aiSpec.background || normalizedTicket.body || '').slice(0, 1500),
      acceptanceCriteria: Array.isArray(aiSpec.acceptanceCriteria)
        ? aiSpec.acceptanceCriteria.map(String).slice(0, 10)
        : ['需求边界明确', '通过相关门禁测试'],
      labels,
    };
    const poolRes = upsertFeaturePoolSafe(store, {
      id: ticketId,
      ticketId,
      lane: 'feature_request',
      ...spec,
    });
    store.updateTicketStatus(ticketId, TICKET_STATUS.FEATURE_POOLED, {
      lane: 'feature_request',
      featureSpec: spec,
    });
    if (typeof deps.createEnhancementIssue === 'function') {
      try {
        await deps.createEnhancementIssue({ ticketId, featureSpec: spec });
      } catch {
        // 外部 Issue 创建失败不影响本地需求池
      }
    }
    return {
      lane: 'feature_request',
      ticketId,
      status: TICKET_STATUS.FEATURE_POOLED,
      featureSpec: spec,
      featurePoolDeduplicated: poolRes.deduplicated,
      candidateFiles,
      docPaths,
      usedFallback,
      droppedUnverifiedPaths,
    };
  }

  // suspected_bug：只生成根因卡并停在 Gate 1，绝不进入修复
  const riskLevelCandidate =
    rcInput.riskLevel ||
    base.riskLevel ||
    computeRiskLevel(`${normalizedTicket.title || ''} ${normalizedTicket.body || ''}`);
  const riskLevel = ['low', 'medium', 'high'].includes(riskLevelCandidate)
    ? riskLevelCandidate
    : 'medium';
  const defaultCallChain =
    candidateFiles.length > 0
      ? [...candidateFiles.slice(0, 3), '业务处理链路（待人工确认）']
      : ['用户反馈入口', '待定位相关接口或服务'];

  const contentFields = {
    ticketId,
    title: String(normalizedTicket.title || '疑似缺陷').slice(0, 140),
    summary: summary.slice(0, 1000),
    candidateFiles,
    callChain: ensureStringArray(rcInput.callChain, defaultCallChain),
    reproductionHypothesis: (
      String(rcInput.reproductionHypothesis || '').trim() ||
      base.rootCauseCard?.reproductionHypothesis ||
      `根据工单「${normalizedTicket.title || ''}」描述，需按业务流程复现确认根因。`
    ).slice(0, 1000),
    riskLevel,
    riskReasons: ensureStringArray(
      rcInput.riskReasons,
      base.rootCauseCard?.riskReasons || [
        riskLevel === 'high'
          ? '涉及库存/成本/金额/权限等敏感业务域'
          : '影响正常业务操作，需人工确认影响范围',
      ]
    ),
    suggestedTestFiles,
    recommendedFixScope: ensureStringArray(
      asStringArray(rcInput.recommendedFixScope).filter((p) => !isProtectedPath(p)),
      candidateFiles.length > 0 ? candidateFiles.slice(0, 5) : ['待人工确认根因后确定最小修改范围']
    ),
  };

  const contentHash = hashObjectSha256(contentFields);
  const existingCard = store.getCard(ticketId);
  const existingContentHash = existingCard
    ? hashObjectSha256(
        Object.fromEntries(CARD_BUSINESS_KEYS.map((key) => [key, existingCard[key]]))
      )
    : null;

  // 根因卡业务内容未变时复用原卡与原 createdAt/哈希，保留已有审批与修复进度
  if (existingCard && existingContentHash === contentHash && existingCard.rootCauseHash) {
    const currentStatus =
      store.getTicket(ticketId)?.status || TICKET_STATUS.AWAITING_GATE1_APPROVAL;
    return {
      lane: 'suspected_bug',
      ticketId,
      status: currentStatus,
      rootCauseCard: existingCard,
      gate1Approved:
        store.getApproval?.(ticketId)?.rootCauseHash === existingCard.rootCauseHash ||
        currentStatus === TICKET_STATUS.APPROVED_FOR_FIX,
      candidateFiles,
      usedFallback,
      droppedUnverifiedPaths,
    };
  }

  const cardBase = { ...contentFields, createdAt: nowMs };
  const card = { ...cardBase, rootCauseHash: hashObjectSha256(cardBase) };
  store.saveCard(card);
  store.updateTicketStatus(ticketId, TICKET_STATUS.AWAITING_GATE1_APPROVAL, {
    lane: 'suspected_bug',
    rootCauseHash: card.rootCauseHash,
    riskLevel: card.riskLevel,
  });

  return {
    lane: 'suspected_bug',
    ticketId,
    status: TICKET_STATUS.AWAITING_GATE1_APPROVAL,
    rootCauseCard: card,
    gate1Approved: false,
    candidateFiles,
    usedFallback,
    droppedUnverifiedPaths,
  };
}
