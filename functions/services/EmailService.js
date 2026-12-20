/**
 * 邮件通知服务 (Email Notification Service)
 * ===========================================
 *
 * SOTA 加固（OUT-05）：
 * 1. `getConfig()` 严格 fail-closed：仅显式配置 `EMAIL_ENABLED === 'true'` 时开启；
 * 2. 模板全部动态插值执行 HTML 转义，防止邮件 HTML 注入；
 * 3. 按 `eventType` / `deliveryStatus` 准确渲染签收确认、状态更新与新订单文案；
 * 4. 返回结构化投递结果 `{ success, status: 'sent' | 'skipped' | 'retryable_error' | 'terminal_error', error? }`，
 *    生产/预发环境未配置真实发送传输层时绝不伪造 `{ success: true }`。
 *
 * @module services/EmailService
 */

import { SettingsRepository } from '../repositories/SettingsRepository.js';

const SIMPLE_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function escapeEmailHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isExplicitTrue(value) {
  if (value === true) return true;
  if (typeof value === 'string') {
    return value.trim().toLowerCase() === 'true';
  }
  return false;
}

function isMockAllowedEnv(env = {}) {
  if (isExplicitTrue(env?.EMAIL_ALLOW_MOCK)) return true;
  const environment = String(env?.ENVIRONMENT || '').trim().toLowerCase();
  return environment === 'development' || environment === 'test';
}

/**
 * 格式化订单通知邮件内容（全字段 HTML 转义）
 */
export function buildOrderConfirmationEmail(order = {}) {
  const orderNo = String(order.orderNo || order.id || '').trim();
  const eventType = String(order.eventType || '').trim();
  const resolvedStatus =
    order.status ||
    order.deliveryStatus ||
    (eventType === 'order_delivery_confirmed' ? 'delivered' : 'pending');
  const quantity = Number.isFinite(Number(order.quantity)) ? Number(order.quantity) : 0;
  const createdAt = order.createdAt
    ? new Date(order.createdAt).toLocaleString('zh-CN')
    : new Date().toLocaleString('zh-CN');

  const statusLabels = {
    pending: '待处理',
    confirmed: '已确认',
    rejected: '已驳回',
    production: '生产中',
    shipping: '在途',
    in_transit: '运输中',
    arrived: '已到货',
    fulfilled: '履约完成',
    delivered: '已签收交付',
    void: '已作废',
  };

  const statusLabel = statusLabels[resolvedStatus] || String(resolvedStatus);
  const heading =
    eventType === 'order_delivery_confirmed'
      ? '订单签收确认通知'
      : eventType === 'order_created_by_sales'
        ? '新订单确认通知'
        : '订单状态通知';

  const safeOrderNo = escapeEmailHtml(orderNo);
  const safeStatusLabel = escapeEmailHtml(statusLabel);
  const safeQuantity = escapeEmailHtml(quantity);
  const safeCreatedAt = escapeEmailHtml(createdAt);
  const safeHeading = escapeEmailHtml(heading);

  const quantityRowHtml =
    quantity > 0 || eventType !== 'order_delivery_confirmed'
      ? `
      <tr><td colspan="2" style="height: 8px;"></td></tr>
      <tr>
        <td style="padding: 8px 12px; background: #f3f4f6; border-radius: 4px; font-weight: 500;">数量</td>
        <td style="padding: 8px 12px;">${safeQuantity}</td>
      </tr>`
      : '';

  return {
    subject: `[B1OCK Index] 订单 ${orderNo} ${heading} - ${statusLabel}`,
    html: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
  <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 24px; border-radius: 12px 12px 0 0;">
    <h1 style="color: white; margin: 0; font-size: 20px;">${safeHeading}</h1>
  </div>
  <div style="background: #f9fafb; padding: 24px; border: 1px solid #e5e7eb; border-top: none; border-radius: 0 0 12px 12px;">
    <p>您好，您的订单有新的进展：</p>
    <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
      <tr>
        <td style="padding: 8px 12px; background: #f3f4f6; border-radius: 4px; font-weight: 500; width: 100px;">订单编号</td>
        <td style="padding: 8px 12px;">${safeOrderNo}</td>
      </tr>
      <tr><td colspan="2" style="height: 8px;"></td></tr>
      <tr>
        <td style="padding: 8px 12px; background: #f3f4f6; border-radius: 4px; font-weight: 500;">当前状态</td>
        <td style="padding: 8px 12px;"><strong>${safeStatusLabel}</strong></td>
      </tr>${quantityRowHtml}
      <tr><td colspan="2" style="height: 8px;"></td></tr>
      <tr>
        <td style="padding: 8px 12px; background: #f3f4f6; border-radius: 4px; font-weight: 500;">时间</td>
        <td style="padding: 8px 12px;">${safeCreatedAt}</td>
      </tr>
    </table>
    <p style="margin-top: 20px; color: #6b7280; font-size: 13px;">
      此邮件由系统自动发送，请勿直接回复。
    </p>
  </div>
</body>
</html>`,
    text: `订单 ${orderNo} ${heading}\n\n当前状态: ${statusLabel}${quantity > 0 ? `\n数量: ${quantity}` : ''}\n时间: ${createdAt}\n\n此邮件由系统自动发送。`,
  };
}

export class EmailService {
  constructor(env = {}, deps = {}) {
    this.env = env || {};
    this.settingsRepo =
      deps.settingsRepo ||
      (this.env?.DB ? new SettingsRepository(this.env.DB, { env: this.env }) : null);
    this.fetch = deps.fetch || globalThis.fetch?.bind(globalThis);
    this.transport = deps.transport || this.env?.SEND_EMAIL || null;
  }

  /**
   * 获取邮件配置（严格 fail-closed：仅显式 EMAIL_ENABLED === 'true' 视为启用）
   * @returns {Promise<{enabled: boolean, from: string}>}
   */
  async getConfig() {
    if (!this.settingsRepo) {
      return {
        enabled: isExplicitTrue(this.env?.EMAIL_ENABLED),
        from: String(this.env?.EMAIL_FROM || '').trim(),
      };
    }

    try {
      const emailSettings =
        typeof this.settingsRepo.getByCategory === 'function'
          ? await this.settingsRepo.getByCategory('email')
          : (await this.settingsRepo.getAllGrouped())?.email || {};

      const rawEnabled =
        emailSettings?.EMAIL_ENABLED !== undefined && emailSettings?.EMAIL_ENABLED !== ''
          ? emailSettings.EMAIL_ENABLED
          : this.env?.EMAIL_ENABLED;

      return {
        enabled: isExplicitTrue(rawEnabled),
        from: String(emailSettings?.EMAIL_FROM || this.env?.EMAIL_FROM || '').trim(),
      };
    } catch {
      return {
        enabled: isExplicitTrue(this.env?.EMAIL_ENABLED),
        from: String(this.env?.EMAIL_FROM || '').trim(),
      };
    }
  }

  async _dispatchTransport({ from, to, subject, html, text }) {
    if (this.transport && typeof this.transport.send === 'function') {
      await this.transport.send({ from, to, subject, html, text });
      return { success: true, status: 'sent' };
    }

    if (isMockAllowedEnv(this.env)) {
      return { success: true, status: 'sent', mock: true };
    }

    // 生产/预发环境未绑定真实邮件发送器时绝不谎报成功
    return {
      success: false,
      status: 'skipped',
      error: 'transport_not_configured',
    };
  }

  /**
   * 发送订单通知邮件
   * @param {string} to - 收件人邮箱
   * @param {object} order - 订单数据
   * @returns {Promise<{success: boolean, status: string, error?: string, mock?: boolean}>}
   */
  async sendOrderConfirmation(to, order) {
    const config = await this.getConfig();

    if (!config.enabled) {
      return { success: false, status: 'skipped', error: 'email_disabled' };
    }

    if (!config.from) {
      return { success: false, status: 'skipped', error: 'no_sender_configured' };
    }

    const recipient = String(to || '').trim();
    if (!recipient || !SIMPLE_EMAIL_PATTERN.test(recipient)) {
      return { success: false, status: 'terminal_error', error: 'invalid_recipient' };
    }

    const message = buildOrderConfirmationEmail(order);

    try {
      return await this._dispatchTransport({
        from: config.from,
        to: recipient,
        subject: message.subject,
        html: message.html,
        text: message.text,
      });
    } catch (err) {
      console.error('[EmailService] Send failed:', err?.message || err);
      const isTerminal = Number(err?.statusCode) >= 400 && Number(err?.statusCode) < 500 && Number(err?.statusCode) !== 408 && Number(err?.statusCode) !== 429;
      return {
        success: false,
        status: isTerminal ? 'terminal_error' : 'retryable_error',
        error: String(err?.message || err || 'send_failed'),
      };
    }
  }

  /**
   * 通用邮件发送
   * @param {string} to - 收件人
   * @param {string} subject - 主题
   * @param {string} html - HTML 内容
   * @param {string} text - 纯文本内容
   * @returns {Promise<{success: boolean, status: string, error?: string, mock?: boolean}>}
   */
  async send(to, subject, html, text) {
    const config = await this.getConfig();

    if (!config.enabled) {
      return { success: false, status: 'skipped', error: 'email_disabled' };
    }

    if (!config.from) {
      return { success: false, status: 'skipped', error: 'no_sender_configured' };
    }

    const recipient = String(to || '').trim();
    if (!recipient || !SIMPLE_EMAIL_PATTERN.test(recipient)) {
      return { success: false, status: 'terminal_error', error: 'invalid_recipient' };
    }

    try {
      return await this._dispatchTransport({
        from: config.from,
        to: recipient,
        subject: String(subject || ''),
        html: String(html || ''),
        text: String(text || ''),
      });
    } catch (err) {
      console.error('[EmailService] Send failed:', err?.message || err);
      return {
        success: false,
        status: 'retryable_error',
        error: String(err?.message || err || 'send_failed'),
      };
    }
  }
}
