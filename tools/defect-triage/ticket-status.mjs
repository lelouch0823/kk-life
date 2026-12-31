/**
 * tools/defect-triage/ticket-status.mjs
 *
 * 工单落库状态常量唯一真源。零依赖模块，可被 state-store 等底层模块安全引用。
 */

export const TICKET_STATUS = Object.freeze({
  RECEIVED: 'received',
  REPLIED: 'replied',
  FEATURE_POOLED: 'feature_pooled',
  AWAITING_GATE1_APPROVAL: 'awaiting_gate1_approval',
  GATE1_LABEL_RECEIVED: 'gate1_label_received',
  LABEL_RECEIVED: 'label_received',
  APPROVED_FOR_FIX: 'approved_for_fix',
  FIXING: 'fixing',
  CIRCUIT_BREAKER_FUSED: 'circuit_breaker_fused',
  READY_FOR_MANUAL_PR: 'ready_for_manual_pr',
  AWAITING_HUMAN_PR_MERGE: 'awaiting_human_pr_merge',
  REMOTE_PR_FAILED: 'remote_pr_failed',
  CONFIG_ERROR: 'config_error',
  CANCELLED: 'cancelled',
});

export const TICKET_STATUS_VALUES = new Set(Object.values(TICKET_STATUS));

export function assertValidTicketStatus(status) {
  if (!TICKET_STATUS_VALUES.has(status)) {
    throw new Error(`Invalid ticket status: ${String(status)}`);
  }
  return status;
}
