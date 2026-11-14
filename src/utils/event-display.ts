type DisplayRow = {
  label: string;
  value: string;
};

import { useI18n } from '@/composables/useI18n';

// 标签映射已迁移到 locale（eventDisplay.*）；这里保留 i18n 查询 +
// 可读化启发式回退。READABLE_TOKEN_LABELS（AI/API/ERP 等缩写）语言无关，
// 保留在代码内
const { t } = useI18n();

function lookupEventLabel(key: string): string | null {
  // 与 audit-log 同理：不能用空串 fallback 探测缺失
  const text = t(key);
  return text && text !== key ? text : null;
}

function isBlank(value: unknown): boolean {
  return value === null || value === undefined || value === '';
}

function compactRows(rows: Array<DisplayRow | null>): DisplayRow[] {
  return rows.filter((row): row is DisplayRow => Boolean(row && !isBlank(row.value)));
}

function firstPresent(...values: unknown[]): unknown {
  return values.find((value) => !isBlank(value));
}

function formatCount(value: unknown, unit = ''): string {
  if (isBlank(value)) return '-';
  return `${value}${unit ? ` ${unit}` : ''}`;
}

function toPascalToken(token: string): string {
  if (!token) return '';
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

const READABLE_TOKEN_LABELS: Record<string, string> = {
  ai: 'AI',
  api: 'API',
  erp: 'ERP',
  id: 'ID',
  oauth: 'OAuth',
  po: 'PO',
  rest: 'REST',
  sku: 'SKU',
  spu: 'SPU',
  ui: 'UI',
  url: 'URL',
  vip: 'VIP',
};

function toReadableToken(token: string): string {
  if (!token) return '';
  const normalized = token.toLowerCase();
  return READABLE_TOKEN_LABELS[normalized] || toPascalToken(token);
}

export function formatReadableLabel(value: unknown, suffix = ''): string {
  const raw = String(value || '').trim();
  if (!raw) return '-';
  const label = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map(toReadableToken)
    .join(' ');
  return `${label || raw}${suffix}`;
}

export function formatReadableCode(value: unknown, suffix = ''): string {
  const raw = String(value || '').trim();
  if (!raw) return '-';
  const label = raw
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map(toPascalToken)
    .join('');
  return `${label || raw}${suffix}`;
}

export function formatSummaryValue(value: unknown): string {
  if (isBlank(value)) return '-';
  if (Array.isArray(value)) {
    if (value.length === 0) return '-';
    const hasStructuredItems = value.some((item) => item && typeof item === 'object');
    return hasStructuredItems ? `${value.length} 项` : value.map((item) => formatSummaryValue(item)).join(', ');
  }
  if (typeof value === 'object') {
    return `已填写 ${Object.keys(value as Record<string, unknown>).length} 项`;
  }
  return String(value);
}

export function formatDomainEventType(eventType: unknown): string {
  const raw = String(eventType || '').trim();
  if (!raw) return '-';
  return (
    lookupEventLabel(`eventDisplay.domainEvents.${raw}`) ||
    formatReadableCode(raw.replace(/[-_.]?event$/i, ''), t('eventDisplay.misc.eventSuffix', '事件'))
  );
}

export function formatConsumerName(consumerName: unknown): string {
  const raw = String(consumerName || '').trim();
  if (!raw) return '-';
  return lookupEventLabel(`eventDisplay.consumers.${raw}`) || formatReadableCode(raw);
}

export function formatConsumerStatus(status: unknown): string {
  const raw = String(status || '').trim();
  if (!raw) return '-';
  return lookupEventLabel(`eventDisplay.consumerStatuses.${raw}`) || formatReadableCode(raw);
}

export function formatConsumerJobLabel(job: Record<string, unknown> = {}): string {
  return `${formatConsumerName(job.consumer_name)} · ${formatConsumerStatus(job.status)}`;
}

export function formatBackupRestoreEnvironment(environment: unknown): string {
  const raw = String(environment || '').trim();
  if (!raw) return '未知环境';
  return lookupEventLabel(`eventDisplay.backupEnvironments.${raw}`) || formatReadableCode(raw, t('eventDisplay.misc.envSuffix', '环境'));
}

export function formatBackupRestoreMode(mode: unknown): string {
  const raw = String(mode || '').trim();
  if (!raw) return '-';
  return lookupEventLabel(`eventDisplay.backupRestoreModes.${raw}`) || formatReadableCode(raw, t('eventDisplay.misc.modeSuffix', '模式'));
}

export function formatBackupRestoreStatus(status: unknown): string {
  const raw = String(status || '').trim();
  if (!raw) return '-';
  return lookupEventLabel(`eventDisplay.backupRestoreStatuses.${raw}`) || formatReadableCode(raw);
}

export function buildReplayResultSummaryRows(result: Record<string, unknown> | null = null): DisplayRow[] {
  if (!result) return [];

  const isDryRun = Boolean(result.dryRun || result.dry_run);
  const failed = result.status === 'failed' || Boolean(result.error);
  const consumerName = firstPresent(result.consumerName, result.consumer_name);
  const matchedJobs = firstPresent(result.matchedJobs, result.matched_jobs);
  const affectedEvents = firstPresent(result.affectedEvents, result.affected_events);
  const runId = firstPresent(result.runId, result.run_id);

  return compactRows([
    {
      label: '操作模式',
      value: isDryRun ? 'Dry Run（只检查不执行）' : '正式 Replay',
    },
    consumerName
      ? {
          label: '目标消费者',
          value: formatConsumerName(consumerName),
        }
      : null,
    !isBlank(matchedJobs)
      ? {
          label: '命中消费者',
          value: formatCount(matchedJobs, '个'),
        }
      : null,
    !isBlank(affectedEvents)
      ? {
          label: '命中事件',
          value: Array.isArray(affectedEvents)
            ? formatCount(affectedEvents.length, '条')
            : formatCount(affectedEvents, '条'),
        }
      : null,
    result.status
      ? {
          label: '执行状态',
          value: failed ? '失败' : formatBackupRestoreStatus(result.status),
        }
      : null,
    result.error ? { label: '错误信息', value: String(result.error) } : null,
    runId ? { label: '运行 ID', value: String(runId) } : null,
  ]);
}

export function buildBackupRestoreSummaryRows(result: Record<string, unknown> | null = null): DisplayRow[] {
  if (!result) return [];

  const checkedTables = firstPresent(result.checkedTables, result.checked_tables);
  const restoredRows = firstPresent(result.restoredRows, result.restored_rows);

  return compactRows([
    {
      label: '运行环境',
      value: formatBackupRestoreEnvironment(result.environment),
    },
    {
      label: '恢复模式',
      value: formatBackupRestoreMode(result.mode),
    },
    result.allowed !== undefined
      ? {
          label: '执行许可',
          value: result.allowed === false ? '不允许执行' : '允许执行',
        }
      : null,
    result.executed !== undefined
      ? {
          label: '是否已执行',
          value: result.executed ? '已执行' : '未执行',
        }
      : null,
    !isBlank(checkedTables)
      ? {
          label: '检查数据表',
          value: formatCount(checkedTables, '张'),
        }
      : null,
    !isBlank(restoredRows)
      ? {
          label: '恢复数据行',
          value: formatCount(restoredRows, '行'),
        }
      : null,
    result.status
      ? {
          label: '恢复状态',
          value: formatBackupRestoreStatus(result.status),
        }
      : null,
    result.error ? { label: '错误信息', value: String(result.error) } : null,
  ]);
}
