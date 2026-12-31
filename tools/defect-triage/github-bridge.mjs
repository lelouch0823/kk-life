/**
 * tools/defect-triage/github-bridge.mjs
 *
 * 无状态 GitHub 环境（GitHub Actions runner）与本地 HITL 引擎之间的状态/PR 桥接。
 * 通过 GitHub REST API（固定 https://api.github.com 域名 + HTTPS + 硬超时）：
 * - 将根因卡 JSON 写入 Issue 评论 HTML 注释标记（供跨 workflow 运行恢复且校验哈希）；
 * - 从 Issue 评论恢复最新根因卡；
 * - 从 Issue timeline `labeled` 事件提取 `hitl:approved-fix` 的真实打标 actor 与时间（不可自报伪造）；
 * - 创建待 Review PR（POST /pulls）。
 *
 * 铁律：本文件任何函数都不调用 PR 合并端点（绝不拼接 `/merge` 路径），永不自动合并。
 */

import { hashObjectSha256 } from './state-store.mjs';
import { isBotActor } from './hitl-gates.mjs';
import { buildGithubTicketId } from './ticket-id.mjs';

const GITHUB_API_ORIGIN = 'https://api.github.com';
const CARD_COMMENT_MARKER = 'defect-triage-root-cause-card';

function isStructurallyValidCard(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
  if (typeof card.ticketId !== 'string' || !card.ticketId.trim()) return false;
  if (!Number.isFinite(Number(card.createdAt)) || Number(card.createdAt) <= 0) return false;
  const hash = card.rootCauseHash;
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) return false;
  const payload = { ...card };
  delete payload.rootCauseHash;
  return hashObjectSha256(payload).toLowerCase() === hash.toLowerCase();
}

function parseTimestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/**
 * 分页拉取 GitHub REST 列表接口（每页 100 条，最多 maxPages 页，按 page 参数递增）。
 */
export async function fetchAllGithubPages({
  repo,
  pathWithoutPage,
  token,
  fetchImpl = fetch,
  maxPages = 10,
} = {}) {
  assertRepoOwnerName(repo);
  const all = [];
  const limitPages = Number(maxPages) > 0 ? Math.min(50, Math.floor(Number(maxPages))) : 10;
  const basePath = String(pathWithoutPage || '');
  const sep = basePath.includes('?') ? '&' : '?';
  for (let page = 1; page <= limitPages; page += 1) {
    const batch = await githubApiRequest({
      method: 'GET',
      pathAndQuery: `${basePath}${sep}per_page=100&page=${page}`,
      token,
      fetchImpl,
    });
    const items = Array.isArray(batch) ? batch : [];
    all.push(...items);
    if (items.length < 100) return all;
  }
  throw new Error('GitHub pagination limit exceeded (fail-closed)');
}

function assertRepoOwnerName(repoFullName) {
  const s = String(repoFullName || '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) {
    throw new Error('Invalid GitHub owner/repo format');
  }
  const [owner, name] = s.split('/');
  if (['.', '..'].includes(owner) || ['.', '..'].includes(name)) {
    throw new Error('Invalid GitHub owner/repo format');
  }
  return s;
}

export async function githubApiRequest({
  method = 'GET',
  pathAndQuery,
  token,
  body = undefined,
  timeoutMs = 15000,
  fetchImpl = fetch,
} = {}) {
  const p = String(pathAndQuery || '');
  const httpMethod = String(method || 'GET').toUpperCase();
  // 严格白名单：
  // 1. 只允许 GET / POST 方法（本工具不需要 PUT/PATCH/DELETE）；
  // 2. 路径仅允许 ASCII 安全字符（禁止 '%' 杜绝 %6d%65%72%67%65 / %2f / %2e%2e 编码绕过）；
  // 3. 仅允许 /repos/{owner}/{repo}/... 前缀，且路径段绝不包含 merge 或 merges（分支合并 API）。
  const pathOnly = p.split('?')[0];
  let decoded = p;
  try {
    decoded = decodeURIComponent(p);
  } catch {
    throw new Error('Blocked GitHub API path by policy');
  }
  if (
    !['GET', 'POST'].includes(httpMethod) ||
    !p.startsWith('/repos/') ||
    !/^[A-Za-z0-9/_?.=&-]+$/.test(p) ||
    p.includes('..') ||
    /(?:^|\/)(?:merge|merges)(?:\/|$)/i.test(pathOnly) ||
    /(?:^|\/)(?:merge|merges)(?:\/|$)/i.test(decoded.split('?')[0])
  ) {
    throw new Error('Blocked GitHub API path by policy');
  }
  const url = `${GITHUB_API_ORIGIN}${p}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'kk-defect-triage-hitl',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetchImpl(url, {
    method: httpMethod,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res || res.status < 200 || res.status >= 300) {
    try {
      await res?.body?.cancel?.();
    } catch {
      // ignore
    }
    const err = new Error(`GitHub API HTTP ${res?.status || 0}`);
    err.statusCode = res?.status || 0;
    throw err;
  }
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

/**
 * 清洗写入 Bot 评论的外部/AI 文本：尖括号全角化、反引号替换、控制字符剔除（保留换行）与长度上限。
 * 同时打散根因卡标记字面量，保证真实卡正文除首行外永不出现标记特征。
 */
export function sanitizeBotText(text, maxLength = 8000) {
  const limit = Number(maxLength) > 0 ? Math.floor(Number(maxLength)) : 8000;
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '')
    .replace(/</g, '＜')
    .replace(/>/g, '＞')
    .replace(/`/g, 'ˋ')
    .replace(/defect-triage-root-cause-card/gi, 'defect-triage-card')
    .slice(0, limit);
}

export function encodeCardComment(card) {
  const b64 = Buffer.from(JSON.stringify(card), 'utf8').toString('base64');
  const files = Array.isArray(card.candidateFiles) ? card.candidateFiles : [];
  return [
    `<!-- ${CARD_COMMENT_MARKER}:${b64} -->`,
    '**AI 缺陷分诊根因卡（HITL 卡点一待确认）**',
    '',
    `- 定位候选文件：${files.map((f) => `\`${sanitizeBotText(f, 500)}\``).join(', ') || '待人工补充'}`,
    `- 风险等级：${sanitizeBotText(card.riskLevel || 'medium', 40)}`,
    `- 复现假设：${sanitizeBotText(card.reproductionHypothesis || '')}`,
    `- 卡片哈希：\`${sanitizeBotText(card.rootCauseHash || '', 80)}\``,
    '',
    '> 请研发人工核对根因卡；确认无误后，在本 Issue 添加标签 `hitl:approved-fix` 才会进入沙箱修复。系统只会创建 PR，绝不自动合并。',
  ].join('\n');
}

export function decodeCardFromCommentBody(body) {
  const text = String(body || '');
  const fullRe = new RegExp(`<!--\\s*${CARD_COMMENT_MARKER}:([A-Za-z0-9+/=]+)\\s*-->`, 'g');
  const prefixRe = new RegExp(`<!--\\s*${CARD_COMMENT_MARKER}:`, 'g');
  const matches = [...text.matchAll(fullRe)];
  const prefixCount = [...text.matchAll(prefixRe)].length;
  // fail-closed：全文必须恰好只有 1 个完整标记且只有 1 处标记前缀
  if (matches.length !== 1 || prefixCount !== 1) return null;

  const lines = text.split(/\r?\n/);
  const firstLine = (lines[0] || '').trim();
  if (firstLine !== matches[0][0]) return null;
  if (!/^<!--\s*defect-triage-root-cause-card:[A-Za-z0-9+/=]+\s*-->$/.test(firstLine)) return null;

  const rest = lines.slice(1).join('\n');
  if (rest.includes(CARD_COMMENT_MARKER) || rest.includes('<!--') || rest.includes('-->')) {
    return null;
  }

  try {
    const b64 = matches[0][1];
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    if (Buffer.from(decoded, 'utf8').toString('base64').replace(/=+$/, '') !== b64.replace(/=+$/, '')) {
      return null;
    }
    const parsed = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function assertIssueNumber(issueNumber) {
  const n = Number(issueNumber);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error('Invalid GitHub issue number');
  }
  return n;
}

export async function postRootCauseCardComment({
  repoFullName,
  issueNumber,
  card,
  token,
  fetchImpl = fetch,
}) {
  const repo = assertRepoOwnerName(repoFullName);
  return githubApiRequest({
    method: 'POST',
    pathAndQuery: `/repos/${repo}/issues/${assertIssueNumber(issueNumber)}/comments`,
    token,
    body: { body: encodeCardComment(card) },
    fetchImpl,
  });
}

export async function fetchLatestRootCauseCardFromIssue({
  repoFullName,
  issueNumber,
  token,
  fetchImpl = fetch,
  labelAppliedAt = null,
  trustedBotLogins = undefined,
  expectedTicketId = undefined,
} = {}) {
  const repo = assertRepoOwnerName(repoFullName);
  const issueNum = assertIssueNumber(issueNumber);
  const derivedTicketId = buildGithubTicketId(repo, issueNum);
  if (
    expectedTicketId !== undefined &&
    expectedTicketId !== null &&
    expectedTicketId !== derivedTicketId
  ) {
    return null;
  }

  const botLogins = Array.isArray(trustedBotLogins)
    ? trustedBotLogins.map((s) => String(s || '').trim()).filter(Boolean)
    : [process.env.DEFECT_TRIAGE_BOT_LOGIN || 'github-actions[bot]'];
  const trustedSet = new Set(botLogins);
  if (trustedSet.size === 0) return null;
  const labelTs = parseTimestampMs(labelAppliedAt);

  const comments = await fetchAllGithubPages({
    repo,
    pathWithoutPage: `/repos/${repo}/issues/${issueNum}/comments`,
    token,
    fetchImpl,
    maxPages: 10,
  });

  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const comment = comments[i];
    if (!trustedSet.has(comment?.user?.login)) continue;
    const createdMs = parseTimestampMs(comment?.created_at);
    if (!createdMs) continue;
    if (
      comment.updated_at !== undefined &&
      comment.updated_at !== null &&
      comment.updated_at !== ''
    ) {
      if (Date.parse(comment.updated_at) !== createdMs) continue;
    }
    if (labelTs !== null && createdMs > labelTs) continue;

    const card = decodeCardFromCommentBody(comment?.body);
    if (!isStructurallyValidCard(card)) continue;
    if (
      card.candidateFiles !== undefined &&
      (!Array.isArray(card.candidateFiles) || !card.candidateFiles.every((f) => typeof f === 'string'))
    ) {
      continue;
    }
    if (card.ticketId !== derivedTicketId) continue;
    return card;
  }
  return null;
}

/**
 * 从 GitHub Issue timeline 真实审计记录提取最后一次 `hitl:approved-fix` 打标事件的 actor 与时间。
 * 绝不采用 workflow 触发者自报的 actor，防止绕过卡点一。
 */
export function extractApprovalLabelAuditFromTimeline(timelineEvents = []) {
  const events = Array.isArray(timelineEvents) ? timelineEvents : [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e?.event === 'labeled' && e?.label?.name === 'hitl:approved-fix') {
      return {
        labelActor: String(e?.actor?.login || ''),
        labelAppliedAt: String(e?.created_at || ''),
        labelActorType: e?.actor?.type || null,
      };
    }
    if (e?.event === 'unlabeled' && e?.label?.name === 'hitl:approved-fix') {
      // 标签若后来被移除，则最近一次状态是撤销，不允许沿用旧打标凭证
      return null;
    }
  }
  return null;
}

export async function fetchIssueLabelsAndApprovalAudit({
  repoFullName,
  issueNumber,
  token,
  fetchImpl = fetch,
}) {
  const repo = assertRepoOwnerName(repoFullName);
  const issueNum = assertIssueNumber(issueNumber);
  const issue = await githubApiRequest({
    method: 'GET',
    pathAndQuery: `/repos/${repo}/issues/${issueNum}`,
    token,
    fetchImpl,
  });
  const labels = Array.isArray(issue?.labels)
    ? issue.labels.map((l) => (typeof l === 'string' ? l : String(l?.name || ''))).filter(Boolean)
    : [];
  if (!labels.includes('hitl:approved-fix')) {
    return {
      labels,
      labelActor: null,
      labelAppliedAt: null,
      labelActorType: null,
      labelPermission: null,
      labelPermissionVerified: false,
      labelPermissionDenied: false,
    };
  }

  const timeline = await fetchAllGithubPages({
    repo,
    pathWithoutPage: `/repos/${repo}/issues/${issueNum}/timeline`,
    token,
    fetchImpl,
    maxPages: 10,
  });
  const audit = extractApprovalLabelAuditFromTimeline(timeline);
  const actor = audit?.labelActor || '';
  const actorType = audit?.labelActorType || null;
  const baseAudit = {
    labels,
    labelAppliedAt: audit?.labelAppliedAt || null,
    labelActorType: actorType,
    labelPermission: null,
    labelPermissionVerified: false,
    labelPermissionDenied: false,
  };
  if (
    !actor ||
    isBotActor(actor) ||
    (actorType !== null && actorType !== 'User')
  ) {
    return {
      ...baseAudit,
      labelActor: null,
      labelPermissionDenied: Boolean(actor),
      reasonCode: actor ? 'GATE1_NON_USER_LABEL_ACTOR' : 'GATE1_MISSING_LABEL_ACTOR',
    };
  }

  const perm = await fetchGithubCollaboratorPermission({
    repoFullName: repo,
    username: actor,
    token,
    fetchImpl,
  });
  if (!perm.allowed) {
    return {
      ...baseAudit,
      labelActor: null,
      labelPermission: perm.permission,
      labelPermissionDenied: true,
      reasonCode: perm.reasonCode,
    };
  }
  return {
    ...baseAudit,
    labelActor: actor,
    labelPermission: perm.permission,
    labelPermissionVerified: true,
  };
}

/**
 * 查询 GitHub 仓库协作者权限：仅 write / maintain / admin 具备卡点一审批资格。
 * 404/403/非 2xx 一律 fail-closed 视为无权限。username 仅限 [A-Za-z0-9-]，直接拼入白名单路径。
 */
export async function fetchGithubCollaboratorPermission({
  repoFullName,
  username,
  token,
  fetchImpl = fetch,
} = {}) {
  const repo = assertRepoOwnerName(repoFullName);
  const actor = String(username || '').trim();
  if (!/^[A-Za-z0-9-]{1,39}$/.test(actor)) {
    return { allowed: false, permission: null, roleName: null, reasonCode: 'INVALID_COLLABORATOR_USERNAME' };
  }
  try {
    const data = await githubApiRequest({
      method: 'GET',
      pathAndQuery: `/repos/${repo}/collaborators/${actor}/permission`,
      token,
      fetchImpl,
    });
    const permission = data?.permission ? String(data.permission).toLowerCase() : null;
    const roleName = data?.role_name ? String(data.role_name).toLowerCase() : null;
    const privileged = ['write', 'maintain', 'admin'];
    const allowed =
      Boolean(permission && privileged.includes(permission)) ||
      Boolean(!permission && roleName && privileged.includes(roleName));
    return {
      allowed,
      permission,
      roleName,
      reasonCode: allowed ? 'OK' : 'INSUFFICIENT_REPO_PERMISSION',
    };
  } catch {
    return {
      allowed: false,
      permission: null,
      roleName: null,
      reasonCode: 'COLLABORATOR_PERMISSION_LOOKUP_FAILED',
    };
  }
}

/**
 * 通过 GitHub REST API 创建 Pull Request（仅 POST /pulls，绝不 merge）。
 */
export async function createGithubPullRequestViaApi({
  repoFullName,
  baseBranch = 'main',
  branchName,
  title,
  body = '',
  token,
  fetchImpl = fetch,
}) {
  const repo = assertRepoOwnerName(repoFullName);
  if (!token) throw new Error('GitHub token is required to create PR');
  const cleanBranch = String(branchName || '');
  if (!/^fix\/ai-defect-[a-zA-Z0-9-]{1,100}$/.test(cleanBranch)) {
    throw new Error('Unsafe PR head branch name');
  }
  const cleanBase = String(baseBranch || 'main');
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/.test(cleanBase) || cleanBase.includes('..')) {
    throw new Error('Unsafe PR base branch name');
  }
  const created = await githubApiRequest({
    method: 'POST',
    pathAndQuery: `/repos/${repo}/pulls`,
    token,
    body: {
      title: String(title || 'fix: AI defect fix').slice(0, 256),
      body: String(body || ''),
      head: cleanBranch,
      base: cleanBase,
      draft: false,
    },
    fetchImpl,
  });
  return {
    prNumber: created?.number || null,
    prUrl: created?.html_url || created?.url || null,
  };
}
