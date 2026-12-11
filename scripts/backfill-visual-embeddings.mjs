#!/usr/bin/env node
/**
 * 销售端以图搜图安全断点续传刷库脚本
 *
 * 通过受 CRON_SECRET 保护的 /api/cron/visual-index 分轮拉动增量编码与 R2 快照发布：
 * - 默认严格遵守后端 D1 backfill 免费配额池上限，触顶自动停止，绝不产生超额费用；
 * - 任意中断后重新运行即可无缝断点续传。
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:8080 CRON_SECRET=xxx node scripts/backfill-visual-embeddings.mjs
 *   BASE_URL=https://index.kaylaart.com CRON_SECRET=xxx MAX_ROUNDS=5 BATCH_SIZE=25 node scripts/backfill-visual-embeddings.mjs
 */

const baseUrl = String(process.env.BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const cronSecret = String(process.env.CRON_SECRET || '').trim();
const batchSize = Math.max(1, Math.min(60, Number(process.env.BATCH_SIZE) || 25));
const maxRounds = Math.max(1, Math.min(200, Number(process.env.MAX_ROUNDS) || 20));
const enqueueLimit = Math.max(0, Math.min(3000, Number(process.env.ENQUEUE_LIMIT) || 3000));

if (!cronSecret) {
  console.error('[backfill-visual] 缺少环境变量 CRON_SECRET');
  process.exit(1);
}

let totalProcessed = 0;
let totalFailed = 0;

for (let round = 1; round <= maxRounds; round += 1) {
  const qs = new URLSearchParams({
    maxItems: String(batchSize),
    enqueueLimit: round === 1 ? String(enqueueLimit) : '0',
  });
  const endpoint = `${baseUrl}/api/cron/visual-index?${qs.toString()}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cronSecret}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(60_000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    console.error(`[backfill-visual] 第 ${round} 轮失败 (${res.status}): ${text}`);
    process.exit(1);
  }

  const payload = await res.json();
  const data = payload?.data || {};
  totalProcessed += Number(data.processed || 0);
  totalFailed += Number(data.failed || 0);

  console.log(
    `[backfill-visual] round=${round} enqueued=${data.enqueued || 0} processed=${data.processed || 0} failed=${data.failed || 0} snapshot=${data.snapshot?.snapshotId || '-'} quotaExhausted=${Boolean(data.quotaExhausted)}`
  );

  if (data.quotaExhausted) {
    console.log('[backfill-visual] 已触发当日免费后台配额红线，安全停止，次日 UTC 00:00 后可续跑。');
    break;
  }
  if ((data.processed || 0) === 0 && (data.failed || 0) === 0) {
    console.log('[backfill-visual] 待处理队列已全部清空，刷库完成。');
    break;
  }
}

console.log(`[backfill-visual] 汇总：processed=${totalProcessed}, failed=${totalFailed}`);
