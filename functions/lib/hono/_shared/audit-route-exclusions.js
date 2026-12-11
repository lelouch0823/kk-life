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
    path: '/report',
    classification: 'non_mutating_post',
    reason: 'non-mutating AI report generation request',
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
    file: 'functions/lib/hono/routes/manage/erp-sync.js',
    method: 'POST',
    path: '/connections/:id/test',
    classification: 'non_mutating_post',
    reason: 'non-mutating ERP connection test probe',
  }),
  defineAuditRouteExclusion({
    file: 'functions/lib/hono/routes/manage/erp-sync.js',
    method: 'POST',
    path: '/connections/:id/webhook',
    classification: 'non_mutating_post',
    reason: 'external HMAC-verified ERP inbound webhook callback',
  }),
  defineAuditRouteExclusion({
    file: 'functions/lib/hono/routes/sales/products.js',
    method: 'POST',
    path: '/visual-search',
    classification: 'non_mutating_post',
    reason:
      'non-mutating visual image search query using POST to carry multipart image payload; rate-limited and quota-guarded',
  }),
];
