/**
 * AI Token 估算单一真源（供限流中间件与遥测共用）
 *
 * - 中文字符按 2.5 token/字近似，非 CJK 字符按 4 字符/token 近似；
 * - 多模态图片（无论 Base64 data URL 体积多大）固定按 IMAGE_TOKEN_WEIGHT (500) 折算，
 *   彻底消除 `JSON.stringify(history)` 将 2MB Base64 图误算成 675,000+ token 的严重失真。
 *
 * @module ai/token-estimator
 */

export const REPORT_BASELINE_TOKENS = 1500;
export const IMAGE_TOKEN_WEIGHT = 500;

const CJK_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;

export function estimateTextTokens(text = '') {
  const str = String(text || '');
  if (!str) return 0;
  const cjkCount = (str.match(CJK_REGEX) || []).length;
  const otherCount = str.length - cjkCount;
  return cjkCount * 2.5 + otherCount / 4;
}

/**
 * 估算多轮对话消息数组（不含 Base64 图片原始负载）的 token 消耗。
 * @param {Array} [messages=[]]
 * @returns {number}
 */
export function estimateMessagesTokens(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  let total = 0;

  for (const message of list) {
    const content = message?.content;
    if (typeof content === 'string') {
      total += estimateTextTokens(content);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (part?.type === 'image_url') {
          total += IMAGE_TOKEN_WEIGHT;
        } else if (typeof part?.text === 'string') {
          total += estimateTextTokens(part.text);
        }
      }
    } else if (content && typeof content === 'object') {
      if (content.type === 'image_url') {
        total += IMAGE_TOKEN_WEIGHT;
      } else if (typeof content.text === 'string') {
        total += estimateTextTokens(content.text);
      }
    }
  }

  return Math.max(1, Math.ceil(total));
}

/**
 * 估算完整 AI HTTP 请求体（messages + context + /report 基线）的 token 消耗。
 * @param {Object} [body={}]
 * @param {string} [routePath='']
 * @returns {number}
 */
export function estimateTokensFromBody(body = {}, routePath = '') {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let total = messages.length > 0 ? estimateMessagesTokens(messages) : 0;

  if (body?.context && typeof body.context === 'object') {
    try {
      const ctxStr = JSON.stringify(body.context);
      if (ctxStr && ctxStr !== '{}') {
        total += estimateTextTokens(ctxStr);
      }
    } catch {
      // ignore unserializable context
    }
  }

  const normalizedPath = String(routePath || '').toLowerCase();
  if (normalizedPath.endsWith('/report') || normalizedPath.includes('/ai/report')) {
    total = Math.max(total, REPORT_BASELINE_TOKENS);
  }

  return Math.max(1, Math.ceil(total));
}

/**
 * 检测请求消息中是否包含图片分片。
 * @param {Object} [body={}]
 * @returns {boolean}
 */
export function hasImageBearingMessage(body = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages.some(
    (message) =>
      (Array.isArray(message?.content) &&
        message.content.some((part) => part?.type === 'image_url')) ||
      (message?.content &&
        typeof message.content === 'object' &&
        message.content.type === 'image_url')
  );
}
