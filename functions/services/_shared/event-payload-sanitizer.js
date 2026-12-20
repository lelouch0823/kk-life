/**
 * event-payload-sanitizer — 领域事件与出站 Webhook 安全载荷投影纯模块
 *
 * 与 DomainEventCatalog 解耦为独立纯模块，确保：
 * 1. DomainOutboxPublisher、WebhookDeliveryService 与路由层共享同一套零副作用投影逻辑；
 * 2. 测试或消费侧局部 stub DomainEventCatalog 时不会影响出站边界的 PII/凭据强制净化。
 */

const ACTOR_OBJECT_KEYS = new Set(['user', 'actor', 'operator']);

const FORBIDDEN_EVENT_PAYLOAD_KEYS = new Set([
  'password',
  'password_hash',
  'passwordhash',
  'secret',
  'webhook_secret',
  'webhooksecret',
  'api_key',
  'apikey',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'jwt',
  'sid',
  'jti',
  'tv',
  'token_version',
  'tokenversion',
  'permissions',
  'assignments',
  'isowner',
  'is_owner',
  'iat',
  'exp',
  'authorization',
  'cookie',
  'private_key',
  'privatekey',
]);

/**
 * 统一领域事件与出站 Webhook 安全 Actor 白名单投影（仅允许保留 `{ id, name }`），
 * 彻底阻断 `email`、`phone`、`sid`、`jti`、`tv`、`isOwner`、`permissions`、`assignments` 等认证上下文外泄。
 *
 * @param {Object|null|undefined} actor
 * @returns {{ id: string|null, name: string|null }|null}
 */
export function toSafeEventActor(actor) {
  if (!actor || typeof actor !== 'object' || Array.isArray(actor)) {
    return null;
  }
  const rawId = actor.id;
  const id =
    rawId !== undefined && rawId !== null && String(rawId).trim() !== ''
      ? String(rawId).trim()
      : null;
  const name =
    (typeof actor.name === 'string' && actor.name.trim()) ||
    (typeof actor.username === 'string' && actor.username.trim()) ||
    null;
  return { id, name };
}

function sanitizeEventValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (depth >= 12) return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeEventValue(item, depth + 1, seen));
  }

  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    const normalizedKey = String(key || '').toLowerCase();
    if (FORBIDDEN_EVENT_PAYLOAD_KEYS.has(normalizedKey)) {
      continue;
    }
    if (
      ACTOR_OBJECT_KEYS.has(normalizedKey) &&
      entry &&
      typeof entry === 'object' &&
      !Array.isArray(entry)
    ) {
      out[key] = toSafeEventActor(entry);
      continue;
    }
    const sanitized = sanitizeEventValue(entry, depth + 1, seen);
    if (sanitized !== undefined) {
      out[key] = sanitized;
    }
  }
  return out;
}

/**
 * 对即将写入 `domain_outbox` 或出站投递的事件载荷执行强制安全投影：
 * - 所有 `user`/`actor`/`operator` 对象收敛为 `{ id, name }`；
 * - 递归剔除会话令牌、密钥、权限集合等敏感键。
 *
 * @param {any} payload
 * @returns {Object}
 */
export function sanitizeDomainEventPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {};
  }
  return sanitizeEventValue(payload, 0, new WeakSet());
}
