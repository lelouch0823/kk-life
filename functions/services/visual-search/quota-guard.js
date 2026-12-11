/**
 * VisualSearchQuotaGuard — D1 原子双池日配额硬熔断守卫（Fail-Closed）。
 *
 * 核心保证：
 * 1. 所有 Workers AI / 外部图像向量化调用前必须先经此守卫原子预扣；
 * 2. 单次 db.batch() 内同时校验子池（online / backfill）与全站 total 总池，
 *    配合 `json_extract(CASE WHEN changes() = 1 ...)` 断言保证并发下绝不超发；
 * 3. 下游 AI 请求异常时不回退已预扣配额，从根源阻断重试风暴击穿免费额度。
 */

import { getUtcQuotaWindow, resolveVisualSearchConfig } from './config.js';

const ASSERT_PREVIOUS_WRITE_SQL =
  "SELECT json_extract(CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json' END, '$') AS assert_ok";

function isQuotaAssertionFailure(err) {
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('malformed json') || msg.includes('json');
}

export class VisualSearchQuotaGuard {
  /**
   * @param {D1Database} db
   * @param {Record<string, any>} [env]
   * @param {{ now?: () => number }} [options]
   */
  constructor(db, env = {}, options = {}) {
    this.db = db;
    this.env = env;
    this.config = resolveVisualSearchConfig(env);
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
  }

  /**
   * 原子预扣 1 次 AI 向量化调用额度
   *
   * @param {'online' | 'backfill'} scope
   * @param {{ neuronsCost?: number }} [opts]
   * @returns {Promise<{ allowed: boolean, scope: string, quotaKey: string, retryAfterSeconds: number, reached80Pct: boolean }>}
   */
  async tryConsume(scope = 'online', opts = {}) {
    if (!this.db) {
      return {
        allowed: false,
        scope,
        quotaKey: getUtcQuotaWindow(this.now()).quotaKey,
        retryAfterSeconds: 3600,
        reached80Pct: false,
      };
    }

    const normalizedScope = scope === 'backfill' ? 'backfill' : 'online';
    const nowMs = this.now();
    const { quotaKey, retryAfterSeconds } = getUtcQuotaWindow(nowMs);
    const neuronsCost = Math.max(
      1,
      Math.floor(Number(opts.neuronsCost) || this.config.neuronsPerCall)
    );

    const scopeCallCap =
      normalizedScope === 'online' ? this.config.onlineMaxCalls : this.config.backfillMaxCalls;
    const scopeNeuronCap =
      normalizedScope === 'online' ? this.config.onlineNeuronCap : this.config.backfillNeuronCap;
    const totalCallCap = this.config.dailyMaxCalls;
    const totalNeuronCap = this.config.dailyNeuronCap;

    const stmts = [
      this.db
        .prepare(
          `INSERT OR IGNORE INTO visual_search_quota (
             quota_key, scope, used_calls, used_neurons_est, warned_80pct, updated_at
           ) VALUES (?, 'total', 0, 0, 0, ?)`
        )
        .bind(quotaKey, nowMs),
      this.db
        .prepare(
          `INSERT OR IGNORE INTO visual_search_quota (
             quota_key, scope, used_calls, used_neurons_est, warned_80pct, updated_at
           ) VALUES (?, ?, 0, 0, 0, ?)`
        )
        .bind(quotaKey, normalizedScope, nowMs),
      this.db
        .prepare(
          `UPDATE visual_search_quota
           SET used_calls = used_calls + 1,
               used_neurons_est = used_neurons_est + ?,
               updated_at = ?
           WHERE quota_key = ?
             AND scope = ?
             AND used_calls < ?
             AND (used_neurons_est + ?) <= ?`
        )
        .bind(
          neuronsCost,
          nowMs,
          quotaKey,
          normalizedScope,
          scopeCallCap,
          neuronsCost,
          scopeNeuronCap
        ),
      this.db.prepare(ASSERT_PREVIOUS_WRITE_SQL),
      this.db
        .prepare(
          `UPDATE visual_search_quota
           SET used_calls = used_calls + 1,
               used_neurons_est = used_neurons_est + ?,
               updated_at = ?
           WHERE quota_key = ?
             AND scope = 'total'
             AND used_calls < ?
             AND (used_neurons_est + ?) <= ?`
        )
        .bind(neuronsCost, nowMs, quotaKey, totalCallCap, neuronsCost, totalNeuronCap),
      this.db.prepare(ASSERT_PREVIOUS_WRITE_SQL),
    ];

    try {
      await this.db.batch(stmts);
    } catch (err) {
      if (isQuotaAssertionFailure(err)) {
        return {
          allowed: false,
          scope: normalizedScope,
          quotaKey,
          retryAfterSeconds,
          reached80Pct: false,
        };
      }
      throw err;
    }

    // 80% 预警一次性标记（原子防重）
    const warnCallThreshold = Math.ceil(totalCallCap * 0.8);
    const warnNeuronThreshold = Math.ceil(totalNeuronCap * 0.8);
    let reached80Pct = false;
    try {
      const warnRes = await this.db
        .prepare(
          `UPDATE visual_search_quota
           SET warned_80pct = 1, updated_at = ?
           WHERE quota_key = ?
             AND scope = 'total'
             AND warned_80pct = 0
             AND (used_calls >= ? OR used_neurons_est >= ?)`
        )
        .bind(nowMs, quotaKey, warnCallThreshold, warnNeuronThreshold)
        .run();
      reached80Pct = Number(warnRes?.meta?.changes || 0) === 1;
    } catch {
      // 预警更新失败不阻断已成功预扣的查询
    }

    return {
      allowed: true,
      scope: normalizedScope,
      quotaKey,
      retryAfterSeconds,
      reached80Pct,
    };
  }

  /**
   * 查询当日各池使用状态与剩余比例
   */
  async getDailyStatus() {
    const nowMs = this.now();
    const { quotaKey, utcDate, retryAfterSeconds } = getUtcQuotaWindow(nowMs);
    const defaultRow = { used_calls: 0, used_neurons_est: 0, warned_80pct: 0 };

    if (!this.db) {
      return {
        utcDate,
        quotaKey,
        retryAfterSeconds,
        online: {
          usedCalls: 0,
          maxCalls: this.config.onlineMaxCalls,
          usedNeuronsEst: 0,
          maxNeurons: this.config.onlineNeuronCap,
          available: false,
        },
        backfill: {
          usedCalls: 0,
          maxCalls: this.config.backfillMaxCalls,
          usedNeuronsEst: 0,
          maxNeurons: this.config.backfillNeuronCap,
          available: false,
        },
        total: {
          usedCalls: 0,
          maxCalls: this.config.dailyMaxCalls,
          usedNeuronsEst: 0,
          maxNeurons: this.config.dailyNeuronCap,
          warned80Pct: false,
        },
        onlineRemainingRatio: 0,
      };
    }

    const { results } = await this.db
      .prepare(
        `SELECT scope, used_calls, used_neurons_est, warned_80pct
         FROM visual_search_quota
         WHERE quota_key = ?`
      )
      .bind(quotaKey)
      .all();

    const byScope = new Map((results || []).map((r) => [r.scope, r]));
    const onlineRow = byScope.get('online') || defaultRow;
    const backfillRow = byScope.get('backfill') || defaultRow;
    const totalRow = byScope.get('total') || defaultRow;

    const totalRemainingNeurons = Math.max(
      0,
      this.config.dailyNeuronCap - Number(totalRow.used_neurons_est || 0)
    );
    const totalRemainingCalls = Math.max(
      0,
      this.config.dailyMaxCalls - Number(totalRow.used_calls || 0)
    );

    const onlineRemainingNeurons = Math.min(
      totalRemainingNeurons,
      Math.max(0, this.config.onlineNeuronCap - Number(onlineRow.used_neurons_est || 0))
    );
    const onlineRemainingCalls = Math.min(
      totalRemainingCalls,
      Math.max(0, this.config.onlineMaxCalls - Number(onlineRow.used_calls || 0))
    );

    const backfillRemainingNeurons = Math.min(
      totalRemainingNeurons,
      Math.max(0, this.config.backfillNeuronCap - Number(backfillRow.used_neurons_est || 0))
    );
    const backfillRemainingCalls = Math.min(
      totalRemainingCalls,
      Math.max(0, this.config.backfillMaxCalls - Number(backfillRow.used_calls || 0))
    );

    const onlineCallRatio = onlineRemainingCalls / Math.max(1, this.config.onlineMaxCalls);
    const onlineNeuronRatio = onlineRemainingNeurons / Math.max(1, this.config.onlineNeuronCap);

    return {
      utcDate,
      quotaKey,
      retryAfterSeconds,
      online: {
        usedCalls: Number(onlineRow.used_calls || 0),
        maxCalls: this.config.onlineMaxCalls,
        usedNeuronsEst: Number(onlineRow.used_neurons_est || 0),
        maxNeurons: this.config.onlineNeuronCap,
        available:
          onlineRemainingCalls > 0 && onlineRemainingNeurons >= this.config.neuronsPerCall,
      },
      backfill: {
        usedCalls: Number(backfillRow.used_calls || 0),
        maxCalls: this.config.backfillMaxCalls,
        usedNeuronsEst: Number(backfillRow.used_neurons_est || 0),
        maxNeurons: this.config.backfillNeuronCap,
        available:
          backfillRemainingCalls > 0 && backfillRemainingNeurons >= this.config.neuronsPerCall,
      },
      total: {
        usedCalls: Number(totalRow.used_calls || 0),
        maxCalls: this.config.dailyMaxCalls,
        usedNeuronsEst: Number(totalRow.used_neurons_est || 0),
        maxNeurons: this.config.dailyNeuronCap,
        warned80Pct: Boolean(totalRow.warned_80pct),
      },
      onlineRemainingRatio: Number(Math.min(onlineCallRatio, onlineNeuronRatio).toFixed(3)),
    };
  }
}
