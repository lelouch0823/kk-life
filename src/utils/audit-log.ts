import { safeParseJson } from '@/utils/json.js';
import { useI18n } from '@/composables/useI18n';

// 审计文案的 i18n 查询；动态 key（audit.actions.<raw>）缺失时返回空串由启发式兜底
const { t } = useI18n();

/**
 * 按动态 key 查询文案，缺失返回 null。
 * 不能用 t(key, '') 探测缺失——useI18n 对字符串 fallback 是"缺失即返回
 * fallback"，空串兜底会永远命中；改用无 fallback 调用（缺失时返回 raw key）
 */
function lookupAuditLabel(key: string): string | null {
  const text = t(key);
  return text && text !== key ? text : null;
}

/** 审计日志行数据结构 */
export interface AuditRow {
  summary?: string;
  actor_name?: string;
  actor_id?: string;
  user_id?: string;
  action?: string;
  target_label?: string;
  target_id?: string;
  target_type?: string;
  changes_json?: string | Record<string, unknown>;
  metadata_json?: string | Record<string, unknown>;
  payload?: string | Record<string, unknown>;
  result?: string;
  severity?: string;
  [key: string]: unknown;
}

/** 归一化后的审计日志行 */
export interface NormalizedAuditRow extends AuditRow {
  actor_display: string;
  action_display: string;
  target_display: string;
  summary_display: string;
  details_display: string;
  changes_display: Record<string, unknown> | null;
  metadata_display: Record<string, unknown> | null;
  result: string;
  severity: string;
}

export function parseAuditJson(value: unknown, fallback: Record<string, unknown> | null = null): Record<string, unknown> | null {
  if (!value) return fallback;
  if (typeof value === 'object' && value !== null) return value as Record<string, unknown>;
  return safeParseJson(value, fallback) as Record<string, unknown> | null;
}

function toReadableCode(value: unknown): string {
  const text = String(value || '').trim();
  if (!text) return '-';
  return text
    .replace(/[-_.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, (first) => first.toUpperCase());
}

function formatDetailKey(key: string): string {
  return lookupAuditLabel(`audit.detailFields.${key}`) || toReadableCode(key);
}

function formatDetailValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '-';
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map((item) => formatDetailValue(item)).join(t('audit.misc.valueSeparator', '、')) : '[]';
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

export function formatAuditAction(action: unknown): string {
  const rawAction = String(action || '').trim();
  if (!rawAction) return '-';

  // 已收录动作优先查 locale（audit.actions.<raw>，如 audit.actions.order.create）
  const translated = lookupAuditLabel(`audit.actions.${rawAction}`);
  if (translated) return translated;

  // 未收录动作：启发式拼装（目标 + 动词），目标/动词同样先查 locale
  const parts = rawAction.split('.');
  const verb = parts.at(-1) || rawAction;
  const subjectParts = parts.slice(0, -1);
  const subject = subjectParts.length > 0 ? subjectParts.join('_') : '';
  const subjectLabel = (subject && lookupAuditLabel(`audit.targets.${subject}`)) || toReadableCode(subject);
  const hasVerbLabel = Boolean(lookupAuditLabel(`audit.verbs.${verb}`));
  const verbLabel = lookupAuditLabel(`audit.verbs.${verb}`) || toReadableCode(verb);

  if (!subject || subjectLabel === '-') return verbLabel;
  if (!hasVerbLabel) return `${subjectLabel} ${toReadableCode(verb).toLowerCase()}`;
  return `${verbLabel}${subjectLabel}`;
}

export function formatAuditTarget(row: AuditRow = {}): string {
  const targetType = String(row.target_type || '').trim();
  const targetTypeLabel = targetType
    ? lookupAuditLabel(`audit.targets.${targetType}`) || toReadableCode(targetType)
    : t('audit.misc.targetObject', '目标对象');
  const targetIdentifier = row.target_label || row.target_id;
  return targetIdentifier ? `${targetTypeLabel} / ${targetIdentifier}` : targetTypeLabel;
}

export function formatAuditSummary(row: AuditRow = {}): string {
  if (row.summary) return row.summary;
  const actor = row.actor_name || row.actor_id || row.user_id || t('audit.misc.unknownActor', 'Unknown');
  const action = formatAuditAction(row.action);
  const target = formatAuditTarget(row);
  return `${actor} ${action} ${target}`;
}

export function normalizeAuditRow(row: AuditRow = {}): NormalizedAuditRow {
  const changes = parseAuditJson(row.changes_json, null);
  const metadata = parseAuditJson(row.metadata_json, parseAuditJson(row.payload, null));
  return {
    ...row,
    actor_display: row.actor_name || row.actor_id || row.user_id || '-',
    action_display: formatAuditAction(row.action),
    target_display: formatAuditTarget(row),
    summary_display: formatAuditSummary(row),
    details_display: formatAuditDetails({ ...row, changes_json: changes, metadata_json: metadata }),
    changes_display: changes,
    metadata_display: metadata,
    result: row.result || 'success',
    severity: row.severity || 'normal',
  };
}

export function formatAuditResult(result: unknown): string {
  const raw = String(result || 'success').trim().toLowerCase();
  if (!raw) return '-';
  return lookupAuditLabel(`audit.results.${raw}`) || toReadableCode(raw);
}

export function formatAuditSeverity(severity: unknown): string {
  const raw = String(severity || 'normal').trim().toLowerCase();
  if (!raw) return '-';
  return lookupAuditLabel(`audit.severities.${raw}`) || toReadableCode(raw);
}

export function formatAuditActorType(actorType: unknown): string {
  const raw = String(actorType || '').trim().toLowerCase();
  if (!raw) return '-';
  return lookupAuditLabel(`audit.actorTypes.${raw}`) || toReadableCode(raw);
}

export function formatAuditDetails(row: AuditRow = {}): string {
  const changes = parseAuditJson(row.changes_json, null);
  const metadata = parseAuditJson(row.metadata_json, parseAuditJson(row.payload, null));
  const details = changes || metadata;
  if (details) {
    const kvSep = t('audit.misc.keyValueSeparator', '：');
    const entrySep = t('audit.misc.entrySeparator', '；');
    const entries = Object.entries(details)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${formatDetailKey(key)}${kvSep}${formatDetailValue(value)}`);
    return entries.length > 0 ? entries.join(entrySep) : '-';
  }
  return '-';
}
