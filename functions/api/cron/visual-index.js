/**
 * 定时任务：以图搜图增量编码与 R2 二进制快照发布
 * 触发方式：外部 Cron 服务调用 GET/POST /api/cron/visual-index
 * 鉴权：Header Authorization: Bearer <CRON_SECRET>
 *
 * 严格遵循零超额红线：仅消耗 `backfill` 后台免费子池（默认不超过每日免费线 30%），
 * 触达上限即优雅暂停并于次日 UTC 00:00 续跑。
 */

import { success, error } from '../utils/response.js';
import { isCronAuthorized } from '../utils/cron-auth.js';
import { VisualSearchService } from '../../services/visual-search/VisualSearchService.js';

export async function onRequest(context) {
  const { env, request } = context;

  if (!isCronAuthorized(request, env)) {
    return error('Unauthorized', 401);
  }

  try {
    const url = new URL(request.url);
    const maxItems = Math.max(
      1,
      Math.min(60, Number(url.searchParams.get('maxItems')) || 30)
    );
    const rawEnqueue = url.searchParams.get('enqueueLimit');
    const enqueueLimit =
      rawEnqueue === null || rawEnqueue === ''
        ? 3000
        : Math.max(0, Math.min(5000, Number(rawEnqueue) || 0));

    const svc = new VisualSearchService(env);
    const enqueueResult =
      enqueueLimit > 0
        ? await svc.enqueueMissingSellableImages({ limit: enqueueLimit })
        : { enqueued: 0, pruned: 0, invalidated: 0 };
    const syncResult = await svc.syncPendingBatch({ maxItems });

    return success(
      {
        ...enqueueResult,
        ...syncResult,
      },
      syncResult.quotaExhausted
        ? 'Visual index sync paused at daily free-tier backfill cap'
        : 'Visual index sync completed'
    );
  } catch (err) {
    console.error('[CronVisualIndex] failed:', err);
    return error(`Cron Visual Index Failed: ${err.message}`, 500);
  }
}
