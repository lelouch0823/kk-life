/**
 * tools/defect-triage/webhook.mjs
 *
 * 缺陷分诊 Webhook 归集服务（HMAC-SHA256 验签 + 请求体限长 + 幂等去重）。
 * 仅依赖 Node 内置模块与 ./state-store.mjs / ./adapters.mjs。
 */

import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { StateStore } from './state-store.mjs';
import { adaptWebhookPayload } from './adapters.mjs';
import { TICKET_STATUS } from './ticket-status.mjs';

const NATIVE_BODY_ONLY_SIGNATURE_HEADERS = ['x-hub-signature-256', 'x-lark-signature'];
const CUSTOM_SIGNATURE_HEADERS = ['x-defect-signature', 'x-signature-256'];

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function computeHmacSha256(rawBody, secret) {
  return crypto.createHmac('sha256', String(secret)).update(rawBody).digest('hex');
}

/**
 * 计算带时间戳绑定的自定义 Webhook HMAC-SHA256：HMAC(secret, `${timestamp}.${rawBody}`)。
 */
export function computeTimestampedHmacSha256(timestamp, rawBody, secret) {
  const ts = String(timestamp ?? '').trim();
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  return crypto
    .createHmac('sha256', String(secret))
    .update(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), bodyBuf]))
    .digest('hex');
}

function getNormalizedHeader(lowerHeaders, name) {
  const v = lowerHeaders[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * 可选时间戳头 x-defect-timestamp 新鲜度校验：携带时要求 |now - ts| <= 5min（支持秒或毫秒）。
 * 未携带时保持兼容返回 true；畸形值一律 fail-closed 返回 false。
 */
export function isWebhookTimestampFresh(headers = {}, nowMs = Date.now(), windowMs = 5 * 60 * 1000) {
  const lowerHeaders = {};
  for (const [key, value] of Object.entries(headers || {})) {
    lowerHeaders[String(key).toLowerCase()] = value;
  }
  const rawTs = getNormalizedHeader(lowerHeaders, 'x-defect-timestamp');
  if (rawTs === undefined || rawTs === null) return true;
  const trimmed = String(rawTs).trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return false;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return false;
  const tsMs = num < 1e11 ? num * 1000 : num;
  return Math.abs(Number(nowMs) - tsMs) <= windowMs;
}

function matchesExpectedDigest(rawValue, expectedBuf) {
  const values = Array.isArray(rawValue) ? rawValue : [rawValue];
  for (const entry of values) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    const hex = trimmed.startsWith('sha256=') ? trimmed.slice('sha256='.length) : trimmed;
    if (!/^[a-fA-F0-9]{64}$/.test(hex)) continue;
    const providedBuf = Buffer.from(hex, 'hex');
    if (providedBuf.length !== 32) continue;
    if (crypto.timingSafeEqual(expectedBuf, providedBuf)) return true;
  }
  return false;
}

export function verifyWebhookSignature({
  rawBody,
  headers = {},
  secret,
  nowMs = Date.now(),
  requireTimestamp = false,
}) {
  if (!secret) return false;
  if (!isWebhookTimestampFresh(headers, nowMs)) return false;
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  const lowerHeaders = {};
  for (const [key, value] of Object.entries(headers || {})) {
    lowerHeaders[String(key).toLowerCase()] = value;
  }

  const rawTs = getNormalizedHeader(lowerHeaders, 'x-defect-timestamp');
  const hasTimestamp = rawTs !== undefined && rawTs !== null;
  const trimmedTs = hasTimestamp ? String(rawTs).trim() : '';

  const bodyOnlyExpected = crypto.createHmac('sha256', secret).update(bodyBuf).digest();

  // GitHub / 飞书等原生签名头按原生 rawBody 协议验签（如同时携带过期 x-defect-timestamp 上方已拦截）
  for (const headerName of NATIVE_BODY_ONLY_SIGNATURE_HEADERS) {
    if (matchesExpectedDigest(lowerHeaders[headerName], bodyOnlyExpected)) return true;
  }

  // 自定义签名头：当携带 x-defect-timestamp 时，强制将 timestamp 纳入 HMAC(`${ts}.${rawBody}`)防改头重放
  if (hasTimestamp) {
    const tsExpected = crypto
      .createHmac('sha256', secret)
      .update(Buffer.concat([Buffer.from(`${trimmedTs}.`, 'utf8'), bodyBuf]))
      .digest();
    for (const headerName of CUSTOM_SIGNATURE_HEADERS) {
      if (matchesExpectedDigest(lowerHeaders[headerName], tsExpected)) return true;
    }
    return false;
  }

  if (requireTimestamp) return false;

  for (const headerName of CUSTOM_SIGNATURE_HEADERS) {
    if (matchesExpectedDigest(lowerHeaders[headerName], bodyOnlyExpected)) return true;
  }
  return false;
}

async function withTimeout(fn, timeoutMs) {
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : 30000;
  const controller = new AbortController();
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(() => fn(controller.signal)),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error(`handler timed out after ${ms}ms`));
          reject(new Error(`handler timed out after ${ms}ms`));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function createDedupGuard(stateStore) {
  const fallbackEntries = new Map();
  const ttlMs = 24 * 60 * 60 * 1000;
  return function isDuplicate(key) {
    try {
      return Boolean(stateStore.isDuplicate(key));
    } catch {
      // 兜底：底层持久化去重不可用时，用进程内有界 Map 保证同进程幂等
      const now = Date.now();
      for (const [k, ts] of fallbackEntries) {
        if (now - ts > ttlMs || fallbackEntries.size > 5000) fallbackEntries.delete(k);
      }
      if (fallbackEntries.has(key)) return true;
      fallbackEntries.set(key, now);
      return false;
    }
  };
}

function createTwoPhaseDedupRunner(stateStore, legacyIsDuplicate, idemKey) {
  const supportsTwoPhase =
    typeof stateStore.beginDedup === 'function' &&
    typeof stateStore.commitDedup === 'function' &&
    typeof stateStore.abortDedup === 'function';
  let inTwoPhase = false;

  return {
    tryStart() {
      if (supportsTwoPhase) {
        try {
          const started = Boolean(stateStore.beginDedup(idemKey));
          inTwoPhase = started;
          return started;
        } catch {
          // 文件锁异常时回退到单阶段/进程内兜底，避免服务不可用
          inTwoPhase = false;
        }
      }
      return !legacyIsDuplicate(idemKey);
    },
    commit() {
      if (inTwoPhase) stateStore.commitDedup(idemKey);
      inTwoPhase = false;
    },
    abort() {
      if (inTwoPhase) {
        try {
          stateStore.abortDedup(idemKey);
        } catch {
          // 尽力释放
        }
      }
      inTwoPhase = false;
    },
  };
}

function safeJsonValue(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function formatSafeLogMessage(err, secret) {
  let msg = String(err?.message || err || 'unknown error');
  if (secret) msg = msg.split(String(secret)).join('[redacted]');
  return msg.slice(0, 300);
}

export function createDefectWebhookServer(options = {}) {
  const secret = options.secret;
  if (!secret) {
    throw new Error('DEFECT_TRIAGE_WEBHOOK_SECRET is required (fail-closed)');
  }

  const host = options.host || '127.0.0.1';
  const port = options.port ?? 8789;
  void host;
  void port;
  const maxBodyBytes = Number(options.maxBodyBytes) > 0 ? Number(options.maxBodyBytes) : 256 * 1024;
  const webhookPath = options.path || '/webhook/defect';
  const onTicket = typeof options.onTicket === 'function' ? options.onTicket : null;
  const onLabelEvent = typeof options.onLabelEvent === 'function' ? options.onLabelEvent : null;
  const logger = options.logger || console;
  const handlerTimeoutMs =
    Number(options.handlerTimeoutMs) > 0 ? Number(options.handlerTimeoutMs) : 30000;
  const requireTimestamp = Boolean(options.requireTimestamp);

  const stateStore =
    options.stateStore ||
    new StateStore({
      stateDir: options.stateDir || path.join(process.cwd(), '.defect-triage'),
    });

  const isDuplicate = createDedupGuard(stateStore);

  const server = http.createServer(async (req, res) => {
    let finished = false;
    const sendJson = (statusCode, obj, extraHeaders = {}) => {
      if (finished || res.writableEnded) return;
      finished = true;
      const body = obj === undefined ? '' : JSON.stringify(obj);
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        ...extraHeaders,
      };
      if (obj !== undefined) headers['content-length'] = Buffer.byteLength(body);
      res.writeHead(statusCode, headers);
      if (obj === undefined) res.end();
      else res.end(body);
    };

    req.on('error', (err) => {
      logger?.error?.(
        `[defect-triage-webhook] request error: ${formatSafeLogMessage(err, secret)}`
      );
    });
    res.on('error', (err) => {
      logger?.error?.(
        `[defect-triage-webhook] response error: ${formatSafeLogMessage(err, secret)}`
      );
    });

    try {
      const pathname = new URL(req.url || '/', 'http://localhost').pathname;
      if (req.method === 'OPTIONS') {
        finished = true;
        res.writeHead(204);
        res.end();
        return;
      }
      if (pathname !== webhookPath) {
        req.resume();
        sendJson(404, { ok: false, error: 'not_found' });
        return;
      }
      if (req.method !== 'POST') {
        req.resume();
        sendJson(405, { ok: false, error: 'method_not_allowed' }, { Allow: 'POST' });
        return;
      }

      const contentLength = Number(req.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
        req.resume();
        sendJson(413, { ok: false, error: 'payload_too_large' });
        return;
      }

      const chunks = [];
      let receivedBytes = 0;
      let abortedByLimit = false;

      const rawBuf = await new Promise((resolve) => {
        req.on('data', (chunk) => {
          if (finished || abortedByLimit) return;
          receivedBytes += chunk.length;
          if (receivedBytes > maxBodyBytes) {
            abortedByLimit = true;
            req.resume();
            sendJson(413, { ok: false, error: 'payload_too_large' });
            resolve(null);
            return;
          }
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        req.on('end', () => {
          if (finished || abortedByLimit) {
            resolve(null);
            return;
          }
          resolve(Buffer.concat(chunks));
        });
        req.on('close', () => {
          resolve(null);
        });
      });

      if (finished || rawBuf === null) return;

      if (
        !verifyWebhookSignature({
          rawBody: rawBuf,
          headers: req.headers,
          secret,
          requireTimestamp,
        })
      ) {
        sendJson(401, { ok: false, error: 'invalid_signature' });
        return;
      }

      let payload;
      try {
        payload = JSON.parse(rawBuf.toString('utf8'));
      } catch {
        sendJson(400, { ok: false, error: 'invalid_json' });
        return;
      }

      const deliveryId = req.headers['x-github-delivery'] || req.headers['x-request-id'] || null;
      // 接收时刻 nowMs 作为兜底 labelAppliedAt；adapters 优先采用 payload 自带可信 labeled 时间字段
      const receivedAtMs = Date.now();
      const event = adaptWebhookPayload({
        headers: req.headers,
        payload,
        deliveryId,
        nowMs: receivedAtMs,
      });

      if (event.kind === 'challenge') {
        sendJson(200, { challenge: event.challenge });
        return;
      }
      if (event.kind === 'ignored') {
        sendJson(200, { ok: true, ignored: true, reasonCode: event.reasonCode });
        return;
      }
      if (event.kind === 'invalid') {
        sendJson(400, { ok: false, error: event.reasonCode });
        return;
      }

      if (event.kind === 'label_event') {
        const idemKey = `label:${event.ticket.ticketId}:${event.label}:${sha256Hex(rawBuf)}`;
        const dedup = createTwoPhaseDedupRunner(stateStore, isDuplicate, idemKey);
        if (!dedup.tryStart()) {
          sendJson(200, { ok: true, duplicate: true });
          return;
        }
        try {
          if (onLabelEvent) {
            const result = await withTimeout(
              (signal) => onLabelEvent(event, { stateStore, signal }),
              handlerTimeoutMs
            );
            dedup.commit();
            sendJson(200, {
              ok: true,
              kind: 'label_event',
              duplicate: false,
              isApprovalLabel: event.isApprovalLabel,
              label: event.label,
              result: safeJsonValue(result),
            });
          } else {
            const nextStatus = event.isApprovalLabel
              ? TICKET_STATUS.GATE1_LABEL_RECEIVED
              : TICKET_STATUS.LABEL_RECEIVED;
            if (!stateStore.getTicket(event.ticket.ticketId)) {
              stateStore.saveTicket({ ...event.ticket, status: nextStatus });
            }
            stateStore.updateTicketStatus(event.ticket.ticketId, nextStatus, {
              lastLabelEvent: {
                label: event.label,
                actor: event.actor,
                labelAppliedAt: event.labelAppliedAt,
              },
            });
            dedup.commit();
            sendJson(202, {
              ok: true,
              queued: false,
              kind: 'label_event',
              isApprovalLabel: event.isApprovalLabel,
              label: event.label,
            });
          }
        } catch (err) {
          dedup.abort();
          logger?.error?.(
            `[defect-triage-webhook] onLabelEvent failed: ${formatSafeLogMessage(err, secret)}`
          );
          sendJson(500, { ok: false, error: 'handler_failed' });
        }
        return;
      }

      if (event.kind === 'ticket') {
        const { ticket } = event;
        const idemKey = `ticket:${ticket.ticketId}:${sha256Hex(rawBuf)}`;
        const dedup = createTwoPhaseDedupRunner(stateStore, isDuplicate, idemKey);
        if (!dedup.tryStart()) {
          sendJson(200, { ok: true, duplicate: true, ticketId: ticket.ticketId });
          return;
        }
        try {
          stateStore.saveTicket({ ...ticket, status: TICKET_STATUS.RECEIVED });
          if (onTicket) {
            const result = await withTimeout(
              (signal) => onTicket(ticket, { stateStore, signal }),
              handlerTimeoutMs
            );
            dedup.commit();
            sendJson(200, {
              ok: true,
              ticketId: ticket.ticketId,
              duplicate: false,
              result: safeJsonValue(result),
            });
            return;
          }
          dedup.commit();
          sendJson(202, { ok: true, received: true, ticketId: ticket.ticketId });
        } catch (err) {
          dedup.abort();
          logger?.error?.(
            `[defect-triage-webhook] onTicket failed: ${formatSafeLogMessage(err, secret)}`
          );
          sendJson(500, { ok: false, error: 'handler_failed' });
        }
        return;
      }

      sendJson(200, { ok: true, ignored: true, reasonCode: 'UNKNOWN_EVENT_KIND' });
    } catch (err) {
      logger?.error?.(
        `[defect-triage-webhook] unhandled error: ${formatSafeLogMessage(err, secret)}`
      );
      sendJson(500, { ok: false, error: 'internal_error' });
    }
  });

  server.on('clientError', (err, socket) => {
    logger?.error?.(`[defect-triage-webhook] clientError: ${formatSafeLogMessage(err, secret)}`);
    if (socket && !socket.destroyed && !socket.writableEnded) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
  });

  return server;
}
