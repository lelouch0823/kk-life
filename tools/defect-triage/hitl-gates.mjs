/**
 * tools/defect-triage/hitl-gates.mjs
 *
 * 双人工卡点（HITL）凭证门控：
 * - Gate 1（Root Cause Gate）：必须存在绑定当前根因卡哈希的人工审批凭证
 *   （本地审批文件或 GitHub 标签 `hitl:approved-fix` + 非 bot 打标人 + 标签时间晚于卡片生成时间）；
 *   根因卡字段被篡改（哈希完整性校验失败）或审批哈希与卡片不符一律拒绝。
 * - Gate 2（PR Merge Gate）：默认禁止任何远端推送；仅当显式开启双开关时才允许推 `fix/ai-defect-*`
 *   分支并创建待 Review PR；本模块与整个工具链永不执行合并 PR 操作。
 */

import { hashObjectSha256 } from './state-store.mjs';
import { TICKET_STATUS } from './ticket-status.mjs';

export const GATE1_LABEL = 'hitl:approved-fix';
export const GATE2_RULES = Object.freeze({
  autoMerge: false,
  allowMergeCommand: false,
});

/**
 * 判断操作者是否为机器人/空主体（Gate 1 必须人类放行，拒绝 bot 自我审批）。
 */
export function isBotActor(actor) {
  if (typeof actor !== 'string' || !actor.trim()) return true;
  const s = actor.trim().toLowerCase();
  return (
    s.startsWith('bot') || s.endsWith('-bot') || s.includes('[bot]') || s.includes('github-actions')
  );
}

/**
 * 校验根因卡内嵌哈希与字段内容一致（防止改卡不改哈希的篡改）。
 */
export function verifyCardIntegrity(rootCauseCard) {
  if (!rootCauseCard || typeof rootCauseCard !== 'object' || Array.isArray(rootCauseCard)) {
    return false;
  }
  const hash = rootCauseCard.rootCauseHash;
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) return false;
  const payload = { ...rootCauseCard };
  delete payload.rootCauseHash;
  return hashObjectSha256(payload).toLowerCase() === hash.toLowerCase();
}

function toTimestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === 'string' && value.trim()) {
    if (/^\d+$/.test(value.trim())) {
      const n = Number(value.trim());
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function normalizeLabelNames(labels) {
  if (!Array.isArray(labels)) return [];
  return labels
    .map((l) => (typeof l === 'string' ? l : String(l?.name || '')))
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Gate 1 凭证校验（纯校验 + 标签通过后落本地绑定快照）。
 */
export function verifyGate1Approval({
  ticketId,
  rootCauseCard,
  labels = [],
  labelActor = null,
  labelAppliedAt = null,
  stateStore = null,
} = {}) {
  const id = String(ticketId || '');
  if (
    !id ||
    !rootCauseCard ||
    typeof rootCauseCard !== 'object' ||
    String(rootCauseCard.ticketId || '') !== id ||
    !rootCauseCard.rootCauseHash
  ) {
    return { approved: false, reasonCode: 'INVALID_ROOT_CAUSE_CARD' };
  }

  // 根因卡必须携带有效的正时间戳 createdAt（否则无法可靠判断“标签晚于卡片生成”，fail-closed）
  const cardCreatedAt = toTimestampMs(rootCauseCard.createdAt);
  if (!cardCreatedAt) {
    return { approved: false, reasonCode: 'INVALID_ROOT_CAUSE_CARD' };
  }

  if (!verifyCardIntegrity(rootCauseCard)) {
    return { approved: false, reasonCode: 'ROOT_CAUSE_HASH_INTEGRITY_FAILED' };
  }

  const localApproval = stateStore ? stateStore.getApproval(id) : null;
  if (localApproval) {
    if (!localApproval.approvedBy || isBotActor(localApproval.approvedBy)) {
      return { approved: false, reasonCode: 'GATE1_BOT_APPROVER_FORBIDDEN' };
    }
    if (localApproval.rootCauseHash !== rootCauseCard.rootCauseHash) {
      return { approved: false, reasonCode: 'GATE1_HASH_MISMATCH' };
    }
    const approvedAt = toTimestampMs(localApproval.approvedAt);
    if (!approvedAt) {
      return { approved: false, reasonCode: 'GATE1_INVALID_APPROVAL_RECORD' };
    }
    return {
      approved: true,
      method: 'approval_file',
      approvedBy: localApproval.approvedBy,
      approvedAt,
      rootCauseHash: rootCauseCard.rootCauseHash,
    };
  }

  const labelNames = normalizeLabelNames(labels);
  if (!labelNames.includes(GATE1_LABEL)) {
    return { approved: false, reasonCode: 'GATE1_NOT_APPROVED' };
  }

  if (!labelActor) {
    return { approved: false, reasonCode: 'GATE1_MISSING_LABEL_ACTOR' };
  }
  if (isBotActor(labelActor)) {
    return { approved: false, reasonCode: 'GATE1_BOT_APPROVER_FORBIDDEN' };
  }

  const labelTs = toTimestampMs(labelAppliedAt);
  if (!labelTs) {
    return { approved: false, reasonCode: 'GATE1_INVALID_LABEL_TIMESTAMP' };
  }
  if (labelTs < cardCreatedAt) {
    return { approved: false, reasonCode: 'GATE1_LABEL_BEFORE_CARD' };
  }

  const snapshot = {
    ticketId: id,
    approvedBy: String(labelActor),
    approvedAt: labelTs,
    rootCauseHash: rootCauseCard.rootCauseHash,
    method: 'github_label',
  };
  if (stateStore) stateStore.saveApproval(snapshot);

  return {
    approved: true,
    method: 'github_label',
    approvedBy: snapshot.approvedBy,
    approvedAt: labelTs,
    rootCauseHash: snapshot.rootCauseHash,
  };
}

/**
 * 生成绑定当前根因卡哈希的本地人工审批记录（供 CLI approve 命令调用）。
 */
export function recordLocalApproval({ stateStore, rootCauseCard, approvedBy, note = '' }) {
  if (
    !stateStore ||
    !rootCauseCard?.ticketId ||
    !toTimestampMs(rootCauseCard.createdAt) ||
    !verifyCardIntegrity(rootCauseCard)
  ) {
    return { ok: false, reasonCode: 'INVALID_ROOT_CAUSE_CARD' };
  }
  if (!approvedBy || isBotActor(approvedBy)) {
    return { ok: false, reasonCode: 'GATE1_BOT_APPROVER_FORBIDDEN' };
  }
  const record = stateStore.saveApproval({
    ticketId: String(rootCauseCard.ticketId),
    approvedBy: String(approvedBy),
    approvedAt: Date.now(),
    rootCauseHash: rootCauseCard.rootCauseHash,
    method: 'cli_local_approval',
    note: String(note || '').slice(0, 300),
  });
  stateStore.updateTicketStatus(rootCauseCard.ticketId, TICKET_STATUS.APPROVED_FOR_FIX);
  return { ok: true, approval: record };
}

export function isSafeSandboxBranchName(branchName) {
  return typeof branchName === 'string' && /^fix\/ai-defect-[a-zA-Z0-9-]{1,100}$/.test(branchName);
}

/**
 * Gate 2 远端动作准入：仅允许推送安全前缀的 fix 分支，默认关闭远端推送（需双开关显式开启）。
 */
export function assertRemotePrGate({
  allowRemotePr = false,
  env = process.env,
  branchName,
  baseBranch = 'main',
} = {}) {
  if (
    !isSafeSandboxBranchName(branchName) ||
    branchName === baseBranch ||
    ['main', 'master', 'develop', 'production'].includes(branchName)
  ) {
    return { allowed: false, reasonCode: 'UNSAFE_BRANCH_NAME' };
  }

  // baseBranch 进入 PR base / 远端参数前校验：禁止以 '-' 开头造成 flag 注入、禁止 '..' 或控制字符
  if (
    typeof baseBranch !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/.test(baseBranch) ||
    baseBranch.includes('..')
  ) {
    return { allowed: false, reasonCode: 'UNSAFE_BASE_BRANCH' };
  }

  if (allowRemotePr !== true || env?.DEFECT_TRIAGE_ENABLE_REMOTE_PR !== '1') {
    return { allowed: false, reasonCode: 'REMOTE_PR_DISABLED_BY_DEFAULT' };
  }

  return { allowed: true };
}
