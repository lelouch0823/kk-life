import {
  normalizeAuditRouteFile,
  normalizeAuditRouteKey,
  normalizeAuditRouteMethod,
} from './audit-route-contract.js';

function defineAuditRouteExclusion(input = {}) {
  const file = normalizeAuditRouteFile(input.file);
  const method = normalizeAuditRouteMethod(input.method);
  const path = String(input.path || '').trim();
  const classification = String(input.classification || '').trim();
  const reason = String(input.reason || '').trim();

  if (!file) {
    throw new Error('Audit route exclusion requires file path for file-scoped key isolation');
  }
  if (!method || !path) {
    throw new Error('Audit route exclusion requires method and path');
  }
  if (!classification) {
    throw new Error('Audit route exclusion requires classification');
  }
  if (!reason) {
    throw new Error('Audit route exclusion requires reason');
  }

  return {
    file,
    method,
    path,
    classification,
    reason,
    routeKey: normalizeAuditRouteKey({ method, path }),
    key: normalizeAuditRouteKey({ file, method, path }),
  };
}

export const ignoredAuditRoutes = [
  defineAuditRouteExclusion({
    file: 'functions/lib/hono/routes/manage/products/[id]/dimensions.js',
    method: 'POST',
    path: '/:id/dimensions/impact',
    classification: 'non_mutating_post',
    reason: 'non-mutating impact preview for dimension changes',
  }),
  defineAuditRouteExclusion({
    file: 'functions/lib/hono/routes/manage/files.js',
    method: 'POST',
    path: '/check-hash',
    classification: 'non_mutating_post',
    reason: 'non-mutating upload deduplication preflight check',
  }),
  defineAuditRouteExclusion({
    file: 'functions/lib/hono/routes/manage/ai.js',
    method: 'POST',
    path: '/chat',
    classification: 'non_mutating_post',
    reason:
      'non-mutating AI chat query endpoint; mutating AI actions emit audit_logs directly in action-service.js',
  }),
  defineAuditRouteExclusion({
    file: 'functions/lib/hono/routes/manage/ai.js',
    method: 'POST',
    path: '/stream',
    classification: 'non_mutating_post',
    reason:
      'non-mutating AI streaming query endpoint; mutating AI actions emit audit_logs directly in action-service.js',
  }),
  defineAuditRouteExclusion({
    file: 'functions/lib/hono/routes/v1/permissions.js',
    method: 'POST',
    path: '/check',
    classification: 'non_mutating_post',
    reason: 'non-mutating permission batch evaluation probe',
  }),
  defineAuditRouteExclusion({
    file: 'functions/lib/hono/routes/sales/products.js',
    method: 'POST',
    path: '/visual-search',
    classification: 'non_mutating_post',
    reason:
      'non-mutating visual image search query using POST to carry multipart image payload; rate-limited and quota-guarded',
  }),
  defineAuditRouteExclusion({
    file: 'functions/lib/hono/routes/sales/orders.js',
    method: 'POST',
    path: '/precheck',
    classification: 'non_mutating_post',
    reason:
      'non-mutating deterministic preorder rule precheck preview before order submission; no database writes',
  }),
  defineAuditRouteExclusion({
    file: 'functions/lib/hono/routes/sales/ai.js',
    method: 'POST',
    path: '/chat',
    classification: 'non_mutating_post',
    reason:
      'non-mutating sales read-only AI chat endpoint restricted to the 6 salesperson-scoped read-only tools; write proposals are physically excluded',
  }),
  defineAuditRouteExclusion({
    file: 'functions/lib/hono/routes/sales/ai.js',
    method: 'POST',
    path: '/stream',
    classification: 'non_mutating_post',
    reason:
      'non-mutating sales read-only AI SSE endpoint restricted to the 6 salesperson-scoped read-only tools; write proposals are physically excluded',
  }),
  // Pages 文件式写路由显式策略登记（禁止未评审新增 Pages 写端点游离在审计门禁之外）
  defineAuditRouteExclusion({
    file: 'functions/api/gallery/[token].js',
    method: 'POST',
    path: '/api/gallery/:token',
    classification: 'non_mutating_post',
    reason:
      'non-mutating public gallery password verification endpoint protected by LoginLockoutService',
  }),
  defineAuditRouteExclusion({
    file: 'functions/api/space/[token].js',
    method: 'POST',
    path: '/api/space/:token',
    classification: 'non_mutating_post',
    reason:
      'non-mutating public space password verification endpoint protected by LoginLockoutService',
  }),
  defineAuditRouteExclusion({
    file: 'functions/api/turnstile/verify.js',
    method: 'POST',
    path: '/api/turnstile/verify',
    classification: 'non_mutating_post',
    reason: 'non-mutating Cloudflare Turnstile challenge verification endpoint',
  }),
  defineAuditRouteExclusion({
    file: 'functions/api/cron/backup.js',
    method: 'POST',
    path: '/api/cron/backup',
    classification: 'system_cron_runner',
    reason:
      'machine-to-machine scheduled backup runner authenticated via CRON_SECRET and guardCronRoute',
  }),
  defineAuditRouteExclusion({
    file: 'functions/api/cron/outbox.js',
    method: 'POST',
    path: '/api/cron/outbox',
    classification: 'system_cron_runner',
    reason:
      'machine-to-machine scheduled outbox dispatch & maintenance runner guarded by guardCronRoute',
  }),
  defineAuditRouteExclusion({
    file: 'functions/api/cron/reconcile.js',
    method: 'POST',
    path: '/api/cron/reconcile',
    classification: 'system_cron_runner',
    reason:
      'machine-to-machine scheduled 4D inventory reconciliation runner guarded by guardCronRoute',
  }),
  defineAuditRouteExclusion({
    file: 'functions/api/cron/reminders.js',
    method: 'POST',
    path: '/api/cron/reminders',
    classification: 'system_cron_runner',
    reason: 'machine-to-machine scheduled deadline reminders runner guarded by guardCronRoute',
  }),
  defineAuditRouteExclusion({
    file: 'functions/api/cron/visual-index.js',
    method: 'POST',
    path: '/api/cron/visual-index',
    classification: 'system_cron_runner',
    reason: 'machine-to-machine scheduled visual embedding index builder guarded by guardCronRoute',
  }),
];
