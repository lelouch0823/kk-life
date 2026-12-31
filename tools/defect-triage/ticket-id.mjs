/**
 * tools/defect-triage/ticket-id.mjs
 *
 * GitHub Issue 工单 ID 的唯一定义处（纯函数、零依赖、无循环 import）。
 * adapters、github-bridge 与 cli 必须共用同一推导规则，确保根因卡与 Issue 强绑定。
 */

export function buildGithubTicketId(repoFullName, issueNumber) {
  const safeRepo = String(repoFullName || 'repo').replace(/[^A-Za-z0-9_-]/g, '-');
  return `gh-${safeRepo}-${issueNumber}`;
}
