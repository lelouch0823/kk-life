/**
 * 定时任务：自动化备份
 * 触发方式：外部 Cron 服务调用 GET/POST /api/cron/backup
 * 鉴权：Header Authorization: Bearer <CRON_SECRET>
 */

import { success } from '../utils/response.js';
import { guardCronRoute } from '../../lib/cron/runner.js';
import { performStreamingBackup, cleanupOldBackups } from '../utils/backup-utils.js';

export async function onRequest(context) {
  return guardCronRoute(context, {
    scope: 'backup',
    leaseMs: 180_000,
    allowedMethods: ['GET', 'POST'],
    handler: async ({ env }) => {
      const { filename, compressedSize, originalSize, tables } = await performStreamingBackup(env);
      const deletedCount = await cleanupOldBackups(env, 7);

      return success(
        {
          backup: filename,
          size: compressedSize,
          originalSize,
          tables,
          cleanup: {
            deleted: deletedCount,
            keep: 7,
          },
        },
        'Automatic backup completed'
      );
    },
  });
}
