/**
 * AI 子系统统一结构化脱敏日志器
 *
 * 强制所有 AI 运行态日志经过：
 * 1. 前缀控制字符剥离（防 CR/LF 日志注入）；
 * 2. `serializeLogSafe` 递归敏感凭据脱敏与长度截断。
 *
 * @module ai/logger
 */
import { sanitizeLogPrefix, serializeLogSafe } from './log-safe-serializer.js';

function emitLog(level, tag, payload, { maxLength = 1000 } = {}) {
  const safeTag = sanitizeLogPrefix(tag, 120) || '[AI]';
  const { serialized } = serializeLogSafe({ payload, maxLength });
  if (level === 'error') {
    console.error(safeTag, serialized);
  } else if (level === 'warn') {
    console.warn(safeTag, serialized);
  } else {
    console.info(safeTag, serialized);
  }
}

export const aiLogger = Object.freeze({
  info(tag, payload, options) {
    emitLog('info', tag, payload, options);
  },
  warn(tag, payload, options) {
    emitLog('warn', tag, payload, options);
  },
  error(tag, payload, options) {
    emitLog('error', tag, payload, options);
  },
});
