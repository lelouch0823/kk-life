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
    return hasStructuredItems
      ? t('eventDisplay.summary.itemCount', { count: value.length })
      : value.map((item) => formatSummaryValue(item)).join(', ');
  }
  if (typeof value === 'object') {
    return t('eventDisplay.summary.filledCount', {
      count: Object.keys(value as Record<string, unknown>).length,
    });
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
  if (!raw) return t('eventDisplay.misc.unknownEnvironment', '未知环境');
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
      label: t('eventDisplay.replay.modeLabel', '操作模式'),
      value: isDryRun
        ? t('eventDisplay.replay.dryRunValue', 'Dry Run（只检查不执行）')
        : t('eventDisplay.replay.executeValue', '正式 Replay'),
    },
    consumerName
      ? {
          label: t('eventDisplay.replay.targetConsumerLabel', '目标消费者'),
          value: formatConsumerName(consumerName),
        }
      : null,
    !isBlank(matchedJobs)
      ? {
          label: t('eventDisplay.replay.matchedJobsLabel', '命中消费者'),
          value: formatCount(matchedJobs, t('eventDisplay.units.consumer', '个')),
        }
      : null,
    !isBlank(affectedEvents)
      ? {
          label: t('eventDisplay.replay.affectedEventsLabel', '命中事件'),
          value: Array.isArray(affectedEvents)
            ? formatCount(affectedEvents.length, t('eventDisplay.units.event', '条'))
            : formatCount(affectedEvents, t('eventDisplay.units.event', '条')),
        }
      : null,
    result.status
      ? {
          label: t('eventDisplay.replay.statusLabel', '执行状态'),
          value: failed
            ? t('eventDisplay.backupRestoreStatuses.failed', '失败')
            : formatBackupRestoreStatus(result.status),
        }
      : null,
    result.error
      ? { label: t('eventDisplay.replay.errorLabel', '错误信息'), value: String(result.error) }
      : null,
    runId ? { label: t('eventDisplay.replay.runIdLabel', '运行 ID'), value: String(runId) } : null,
  ]);
}

export function buildBackupRestoreSummaryRows(result: Record<string, unknown> | null = null): DisplayRow[] {
  if (!result) return [];

  const checkedTables = firstPresent(result.checkedTables, result.checked_tables);
  const restoredRows = firstPresent(result.restoredRows, result.restored_rows);

  return compactRows([
    {
      label: t('eventDisplay.backupRestore.environmentLabel', '运行环境'),
      value: formatBackupRestoreEnvironment(result.environment),
    },
    {
      label: t('eventDisplay.backupRestore.modeLabel', '恢复模式'),
      value: formatBackupRestoreMode(result.mode),
    },
    result.allowed !== undefined
      ? {
          label: t('eventDisplay.backupRestore.allowedLabel', '执行许可'),
          value:
            result.allowed === false
              ? t('eventDisplay.backupRestore.allowedNo', '不允许执行')
              : t('eventDisplay.backupRestore.allowedYes', '允许执行'),
        }
      : null,
    result.executed !== undefined
      ? {
          label: t('eventDisplay.backupRestore.executedLabel', '是否已执行'),
          value: result.executed
            ? t('eventDisplay.backupRestore.executedYes', '已执行')
            : t('eventDisplay.backupRestore.executedNo', '未执行'),
        }
      : null,
    !isBlank(checkedTables)
      ? {
          label: t('eventDisplay.backupRestore.checkedTablesLabel', '检查数据表'),
          value: formatCount(checkedTables, t('eventDisplay.units.table', '张')),
        }
      : null,
    !isBlank(restoredRows)
      ? {
          label: t('eventDisplay.backupRestore.restoredRowsLabel', '恢复数据行'),
          value: formatCount(restoredRows, t('eventDisplay.units.row', '行')),
        }
      : null,
    result.status
      ? {
          label: t('eventDisplay.backupRestore.statusLabel', '恢复状态'),
          value: formatBackupRestoreStatus(result.status),
        }
      : null,
    result.error
      ? { label: t('eventDisplay.backupRestore.errorLabel', '错误信息'), value: String(result.error) }
      : null,
  ]);
}
