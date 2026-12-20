/**
 * Webhook 通知服务 (WeChat/DingTalk/Feishu Notifications)
 * ==================================================
 *
 * SOTA 加固（OUT-11）：
 * 1. 全量通过统一 `safeExternalFetch` 出站（含 SSRF/IPv6/NAT64/3xx 阻断/超时/流取消）；
 * 2. 模板键严格对齐 `DomainEventCatalog`（`order_created_by_admin` / `order_created_by_sales` /
 *    `order_status_changed_by_sales` 等），不再因命名漂移退化为裸 JSON；
 * 3. `getConfiguredChannels()` 不再吞掉 D1 异常；`notify()` 返回明确可重试分类标记供 Outbox 重试。
 *
 * @module services/WebhookNotificationService
 */

import { SettingsRepository } from '../repositories/SettingsRepository.js';
import {
  cancelResponseBodySafely,
  safeExternalFetch,
} from '../lib/net/safe-fetch.js';

const CHANNEL_CONFIGS = {
  wechat_work: {
    name: '企业微信',
    buildBody: (message) => ({
      msgtype: 'markdown',
      markdown: {
        content: message,
      },
    }),
  },
  dingtalk: {
    name: '钉钉',
    buildBody: (message) => ({
      msgtype: 'markdown',
      markdown: {
        title: '系统通知',
        text: message,
      },
    }),
  },
  feishu: {
    name: '飞书',
    buildBody: (message) => ({
      msg_type: 'interactive',
      card: {
        header: {
          title: { tag: 'plain_text', content: '系统通知' },
          template: 'blue',
        },
        elements: [
          {
            tag: 'markdown',
            content: message,
          },
        ],
      },
    }),
  },
  generic: {
    name: '通用 Webhook',
    buildBody: (message) => ({
      text: message,
      timestamp: Date.now(),
    }),
  },
};

function formatOrderCreated(p) {
  return `**新订单通知**\n> 订单编号：${p.order_no || p.order_id}\n> 提交人：${p.salesperson_name || p.actor_name || '未知'}\n> 时间：${new Date().toLocaleString('zh-CN')}`;
}

function formatOrderStatusChanged(p) {
  return `**订单状态变更**\n> 订单编号：${p.order_no || p.order_id}\n> 状态：${p.status || '未知'}\n> 操作人：${p.actor_name || p.salesperson_name || '管理员'}`;
}

function formatEventMessage(eventType, payload = {}) {
  const templates = {
    order_created: formatOrderCreated,
    order_created_by_admin: formatOrderCreated,
    order_created_by_sales: formatOrderCreated,
    order_status_changed_by_admin: formatOrderStatusChanged,
    order_status_changed_by_sales: formatOrderStatusChanged,
    order_comment_created_by_admin: (p) =>
      `**订单新留言**\n> 订单编号：${p.order_no || p.order_id}\n> 留言人：${p.actor_name || '管理员'}\n> 内容：${p.comment || ''}`,
    order_delivery_confirmed: (p) =>
      `**订单签收确认**\n> 订单编号：${p.order_no || p.order_id}\n> 确认人：${p.actor_name || '管理员'}`,
    admin_notification_created: (p) => `**系统通知**\n> ${p.title}\n> ${p.content || ''}`,
  };

  const formatter = templates[eventType];
  if (formatter) {
    return formatter(payload);
  }

  return `**${eventType}**\n> ${JSON.stringify(payload, null, 2).slice(0, 500)}`;
}

function isRetryableStatus(statusCode) {
  return statusCode === 408 || statusCode === 429 || statusCode >= 500;
}

export class WebhookNotificationService {
  constructor(db, deps = {}) {
    this.db = db;
    this.env = deps.env || null;
    this.settingsRepo = deps.settingsRepo || new SettingsRepository(db, { env: this.env });
    this.fetch = deps.fetch || globalThis.fetch?.bind(globalThis);
  }

  async getConfiguredChannels() {
    const notifications =
      typeof this.settingsRepo.getByCategory === 'function'
        ? await this.settingsRepo.getByCategory('notifications')
        : (await this.settingsRepo.getAllGrouped())?.notifications || {};
    const channels = [];

    for (const [channelCode, config] of Object.entries(CHANNEL_CONFIGS)) {
      const urlKey = `NOTIFY_WEBHOOK_${channelCode.toUpperCase()}_URL`;
      const enabledKey = `NOTIFY_WEBHOOK_${channelCode.toUpperCase()}_ENABLED`;
      const url = String(notifications?.[urlKey] || '').trim();
      const enabled = notifications?.[enabledKey] !== 'false';

      if (url) {
        channels.push({
          channel: channelCode,
          channelName: config.name,
          url,
          enabled,
        });
      }
    }

    return channels;
  }

  async notify(eventType, payload = {}) {
    const channels = await this.getConfiguredChannels();
    const message = formatEventMessage(eventType, payload);

    const sendPromises = channels.map(async (ch) => {
      if (!ch.enabled) {
        return { channel: ch.channel, success: false, retryable: false, error: 'disabled' };
      }

      try {
        const config = CHANNEL_CONFIGS[ch.channel] || CHANNEL_CONFIGS.generic;
        const body = config.buildBody(message);

        const response = await safeExternalFetch(ch.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          timeoutMs: 10000,
          rejectRedirect: true,
          fetchImpl: this.fetch,
        });

        const responseOk = response.ok;
        const responseStatus = response.status;
        await cancelResponseBodySafely(response);

        return {
          channel: ch.channel,
          success: responseOk,
          retryable: !responseOk && isRetryableStatus(responseStatus),
          error: responseOk ? undefined : `HTTP ${responseStatus}`,
        };
      } catch (err) {
        const isTerminal =
          err?.name === 'BadRequestError' ||
          Number(err?.statusCode) === 400 ||
          err?.code === 'UPSTREAM_REDIRECT_BLOCKED';
        return {
          channel: ch.channel,
          success: false,
          retryable: !isTerminal,
          error: String(err?.message || err || 'network error'),
        };
      }
    });

    const settled = await Promise.allSettled(sendPromises);
    return settled.map((result) =>
      result.status === 'fulfilled'
        ? result.value
        : {
            channel: 'unknown',
            success: false,
            retryable: true,
            error: String(result.reason || 'unexpected error'),
          }
    );
  }

  getSupportedChannels() {
    return Object.entries(CHANNEL_CONFIGS).map(([code, config]) => ({
      code,
      name: config.name,
    }));
  }
}
