import { BadRequestError, ForbiddenError, NotFoundError } from '../lib/hono/errors.js';

const ALLOWED_RESTORE_ENVIRONMENTS = new Set(['development', 'dev', 'preview', 'test', 'local']);
const PRODUCTION_BRANCH_NAMES = new Set(['main', 'master', 'production', 'prod']);
const BACKUP_NAMESPACE_PATTERN = /^backup[_-][a-zA-Z0-9._-]+$/;
const GZIP_MAGIC_BYTE_0 = 0x1f;
const GZIP_MAGIC_BYTE_1 = 0x8b;

function toIsoString(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  return null;
}

/**
 * 备份恢复环境判定（CAT-11 Fail-Closed 白名单）：
 * - 仅当显式声明的 `ENVIRONMENT` 处于已知非生产白名单（`development`/`dev`/`preview`/`test`/`local`），
 *   或显式存在非主干 `CF_PAGES_BRANCH` 时允许恢复规划执行；
 * - 当 `ENVIRONMENT` 与 `CF_PAGES_BRANCH` 均缺失（如 `env = {}`）时返回 `unknown` 且 `allowed = false`，
 *   杜绝生产漏配环境变量时 fail-open 放行破坏性恢复。
 */
function inferEnvironment(env = {}) {
  const explicit = String(env.ENVIRONMENT || '')
    .trim()
    .toLowerCase();
  if (explicit) return explicit;

  const branch = String(env.CF_PAGES_BRANCH || '')
    .trim()
    .toLowerCase();
  if (!branch) return 'unknown';
  if (PRODUCTION_BRANCH_NAMES.has(branch)) return 'production';
  if (branch === 'preview' || branch.startsWith('preview')) return 'preview';
  return 'development';
}

function isRestoreEnvironmentAllowed(environment) {
  return ALLOWED_RESTORE_ENVIRONMENTS.has(String(environment || '').toLowerCase());
}

export function assertValidBackupFilename(filename) {
  const normalized = String(filename || '').trim();
  if (
    !normalized ||
    normalized.includes('..') ||
    normalized.includes('/') ||
    normalized.includes('\\') ||
    !BACKUP_NAMESPACE_PATTERN.test(normalized)
  ) {
    throw new BadRequestError('无效的备份文件名（必须位于 backup_ 命名空间且不含路径字符）');
  }
  return normalized;
}

export class BackupRestoreService {
  constructor(env = {}) {
    this.env = env;
  }

  resolveEnvironmentSummary() {
    const environment = inferEnvironment(this.env);
    const branch = this.env.CF_PAGES_BRANCH || null;
    const allowed = isRestoreEnvironmentAllowed(environment);

    return {
      environment,
      branch,
      allowed,
    };
  }

  async getBackupObject(filename) {
    const safeFilename = assertValidBackupFilename(filename);
    const bucket = this.env.R2_BACKUP_BUCKET;
    if (!bucket) {
      throw new NotFoundError('Backup storage is not configured');
    }

    if (typeof bucket.head === 'function') {
      const object = await bucket.head(safeFilename);
      if (!object) {
        throw new NotFoundError('Backup not found');
      }
      return object;
    }

    if (typeof bucket.get === 'function') {
      const object = await bucket.get(safeFilename);
      if (!object) {
        throw new NotFoundError('Backup not found');
      }
      await Promise.resolve(object.body?.cancel?.()).catch(() => {});
      return object;
    }

    throw new NotFoundError('Backup storage is not configured');
  }

  /**
   * 当备份桶支持 Range 读取且目标为 `.gz` 归档时，读取头部字节验证 gzip 魔数并做流式 JSON 头部探针。
   * 始终释放/取消 R2 流防止连接泄漏。
   */
  async probeBackupIntegrity(filename, size) {
    if (!Number.isFinite(size) || size <= 0) {
      throw new BadRequestError('备份文件为空（0 字节），无法用于恢复');
    }

    const bucket = this.env.R2_BACKUP_BUCKET;
    if (!bucket || typeof bucket.get !== 'function' || !filename.endsWith('.gz')) {
      return { verified: true, method: 'metadata-only', gzipMagicValid: null };
    }

    const probeObj = await bucket.get(filename, { range: { offset: 0, length: 4096 } });
    if (!probeObj) {
      throw new NotFoundError('Backup not found');
    }

    let headBytes = null;
    try {
      if (typeof probeObj.arrayBuffer === 'function') {
        headBytes = new Uint8Array(await probeObj.arrayBuffer());
      } else if (probeObj.body && typeof probeObj.body.getReader === 'function') {
        const reader = probeObj.body.getReader();
        const chunks = [];
        let total = 0;
        try {
          while (total < 4096) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
              chunks.push(chunk);
              total += chunk.byteLength;
            }
          }
        } finally {
          await Promise.resolve(reader.cancel?.()).catch(() => {});
          reader.releaseLock?.();
        }
        headBytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          headBytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
    } finally {
      await Promise.resolve(probeObj.body?.cancel?.()).catch(() => {});
    }

    if (!headBytes || headBytes.byteLength < 2) {
      throw new BadRequestError('备份文件损坏：无法读取 gzip 文件头');
    }
    if (headBytes[0] !== GZIP_MAGIC_BYTE_0 || headBytes[1] !== GZIP_MAGIC_BYTE_1) {
      throw new BadRequestError('备份文件损坏：非合法 gzip 格式（魔数校验失败）');
    }

    return { verified: true, method: 'gzip-header-probe', gzipMagicValid: true };
  }

  async describeBackup(filename) {
    const safeFilename = assertValidBackupFilename(filename);
    const object = await this.getBackupObject(safeFilename);
    const environmentSummary = this.resolveEnvironmentSummary();

    return {
      name: safeFilename,
      size: Number(object.size || 0),
      uploadedAt: toIsoString(object.uploaded),
      etag: object.httpEtag || object.etag || null,
      environment: environmentSummary.environment,
      branch: environmentSummary.branch,
      allowed: environmentSummary.allowed,
    };
  }

  async validateBackup(filename) {
    const backup = await this.describeBackup(filename);
    const integrity = await this.probeBackupIntegrity(backup.name, backup.size);
    return {
      ...backup,
      integrity,
      mode: 'validate',
      dryRun: false,
      message: backup.allowed
        ? 'Backup is available for restore planning.'
        : 'Restore execution is disabled in production or unverified environments.',
    };
  }

  async dryRunRestore(filename, { requestedBy = null } = {}) {
    const backup = await this.describeBackup(filename);
    const integrity = await this.probeBackupIntegrity(backup.name, backup.size);
    return {
      ...backup,
      integrity,
      mode: 'dry-run',
      dryRun: true,
      requestedBy,
      steps: [
        `Verify backup object ${backup.name} exists and passes header integrity probe in backup storage`,
        `Review restore environment guardrails for ${backup.environment}`,
        'Prepare audit summary without mutating database or file storage',
      ],
      summary: `Dry run completed for ${backup.name}. No data was changed.`,
      message: 'Dry run only. No data mutations were performed.',
    };
  }

  async executeRestore(filename, { requestedBy = null } = {}) {
    const backup = await this.describeBackup(filename);
    await this.probeBackupIntegrity(backup.name, backup.size);
    if (!backup.allowed) {
      throw new ForbiddenError(
        'Restore execution is disabled in production or unverified environments. Use validate or dry-run instead.'
      );
    }

    return {
      ...backup,
      mode: 'restore',
      dryRun: false,
      executed: false,
      requestedBy,
      restoreMode: 'audit-summary-only',
      steps: [
        `Validate restore candidate ${backup.name}`,
        'Record operator intent for audit trail',
        'Stop before destructive mutation because restore is audit-summary-only',
      ],
      summary: `Restore request for ${backup.name} was accepted in audit-summary-only mode.`,
      message: 'Restore execution is currently restricted to audit-summary-only mode.',
    };
  }
}

export default BackupRestoreService;
