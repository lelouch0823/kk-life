import { Hono } from 'hono';
import { safeJsonParse } from '../../../../api/utils/json.js';
import { escapeCSV } from '../../../../api/utils/csv.js';
import { AuditLogRepository } from '../../../../repositories/AuditLogRepository.js';
import { BadRequestError } from '../../errors.js';
import { requirePermission } from '../../middleware/auth.js';
import { parsePagination } from '../../_shared/route-helpers.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { AuditAlertService } from '../../../../services/AuditAlertService.js';
import { safeWaitUntil } from '../../../../lib/async/wait-until.js';

const app = new Hono();
const EXPORT_LIMIT = 5000;
const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
};

function normalizeRow(row) {
  return {
    ...row,
    result: row.result || 'success',
    severity: row.severity || 'normal',
    actor_display: row.actor_name || row.actor_id || row.user_id || '-',
    summary_display:
      row.summary ||
      `${row.actor_name || row.actor_id || row.user_id || 'Unknown'} ${row.action || 'unknown'} ${row.target_label || row.target_id || row.target_type || ''}`.trim(),
    changes_json: safeJsonParse(row.changes_json || null, null),
    metadata_json: safeJsonParse(row.metadata_json || row.payload || null, null),
  };
}

function parseOptionalTimestamp(rawValue, fieldName) {
  if (rawValue === undefined || rawValue === null) {
    return undefined;
  }
  const trimmed = String(rawValue).trim();
  if (!trimmed) {
    return undefined;
  }
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric)) {
    throw new BadRequestError(`Invalid ${fieldName} timestamp`);
  }
  return numeric;
}

function parseAuditLogFilters(c) {
  const userId = c.req.query('userId');
  const actorId = c.req.query('actorId');
  const actorType = c.req.query('actorType');
  const action = c.req.query('action');
  const domain = c.req.query('domain');
  const result = c.req.query('result');
  const severity = c.req.query('severity');
  const targetType = c.req.query('targetType');
  const targetId = c.req.query('targetId');
  const start = parseOptionalTimestamp(c.req.query('start'), 'start');
  const end = parseOptionalTimestamp(c.req.query('end'), 'end');

  return {
    repoFilters: {
      userId: userId || undefined,
      actorId: actorId || undefined,
      actorType: actorType || undefined,
      action: action || undefined,
      domain: domain || undefined,
      result: result || undefined,
      severity: severity || undefined,
      targetType: targetType || undefined,
      targetId: targetId || undefined,
      start,
      end,
    },
    auditFilters: {
      userId: userId || null,
      actorId: actorId || null,
      actorType: actorType || null,
      action: action || null,
      domain: domain || null,
      result: result || null,
      severity: severity || null,
      targetType: targetType || null,
      targetId: targetId || null,
      start: start ?? null,
      end: end ?? null,
    },
  };
}

function buildAuditCsv(rows = []) {
  const columns = [
    'id',
    'actor_id',
    'actor_name',
    'action',
    'domain',
    'result',
    'severity',
    'target_type',
    'target_id',
    'target_label',
    'summary',
    'created_at',
  ];
  const lines = [columns.join(',')];
  for (const row of rows) {
    lines.push(columns.map((column) => escapeCSV(row[column])).join(','));
  }
  return lines.join('\n');
}

/**
 * GET /api/manage/audit-logs - 获取审计日志列表
 * 支持分页和过滤（常规浏览不写自激审计行，防止观测者膨胀 D1 写入）
 */
app.get('/', requirePermission('audit:read'), async (c) => {
  const { env } = c;
  const { page, limit } = parsePagination(c, { page: 1, limit: 50 });
  const { repoFilters } = parseAuditLogFilters(c);

  const repo = new AuditLogRepository(env.DB);
  const { results, total } = await repo.list(repoFilters, { page, pageSize: limit });

  c.header('Cache-Control', NO_STORE_HEADERS['Cache-Control']);
  c.header('X-Content-Type-Options', NO_STORE_HEADERS['X-Content-Type-Options']);

  return c.json({
    success: true,
    data: (results || []).map(normalizeRow),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  });
});

/**
 * GET /api/manage/audit-logs/actions - 获取所有可用的审计动作类型
 * （只读目录查询不写自激审计行）
 */
app.get('/actions', requirePermission('audit:read'), async (c) => {
  const { env } = c;

  const repo = new AuditLogRepository(env.DB);
  const actions = await repo.getDistinctActions();

  c.header('Cache-Control', NO_STORE_HEADERS['Cache-Control']);
  c.header('X-Content-Type-Options', NO_STORE_HEADERS['X-Content-Type-Options']);

  return c.json({
    success: true,
    data: actions,
  });
});

app.get('/export', requirePermission('audit:export'), async (c) => {
  const { env } = c;
  const format = String(c.req.query('format') || 'json')
    .trim()
    .toLowerCase();
  const { repoFilters, auditFilters } = parseAuditLogFilters(c);
  const repo = new AuditLogRepository(env.DB);
  const results = await repo.export(repoFilters, EXPORT_LIMIT);

  const normalizedRows = (results || []).map(normalizeRow);
  scheduleAuditEvent(c, {
    domain: 'audit-logs',
    action: 'audit.export',
    result: 'success',
    severity: 'high',
    targetType: 'audit_log',
    summary: `Exported ${normalizedRows.length} audit logs`,
    metadata: { ...auditFilters, format, count: normalizedRows.length },
  });
  const alertService = new AuditAlertService(env.DB);
  // 告警旁路通过 safeWaitUntil 异步容错执行，避免告警表故障中断导出或产生 success+failed 双条矛盾审计
  safeWaitUntil(
    c,
    () =>
      alertService.createAlert({
        alertType: 'audit.export',
        severity: 'high',
        summary: `Exported ${normalizedRows.length} audit logs`,
        metadata: { ...auditFilters, format, count: normalizedRows.length },
      }),
    'audit-export-alert'
  );

  const timestamp = Date.now();
  if (format === 'csv') {
    return new Response(buildAuditCsv(normalizedRows), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="audit-logs-export-${timestamp}.csv"`,
        ...NO_STORE_HEADERS,
      },
    });
  }

  return new Response(JSON.stringify({ success: true, data: normalizedRows }, null, 2), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="audit-logs-export-${timestamp}.json"`,
      ...NO_STORE_HEADERS,
    },
  });
});

export default app;
