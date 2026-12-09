# Logging Guidelines

> Request tracing, structured redaction, secret/PII exclusion, and write-route audit contracts for `functions/`.

---

## Overview

Backend observability relies on three coordinated layers:

1. **Request Tracing**: `traceIdMiddleware` (`functions/lib/hono/middleware/traceId.js`) attaches a sanitized `traceId` to every Hono request, response headers (`X-Trace-Id`, `X-Request-Id`), error envelopes, Sentry tags, and audit records.
2. **Safe Diagnostic Logging**: Hono `logger()` + structured `console.warn` / `console.error` calls with sensitive fields redacted via `maskSensitiveData` / `serializeLogSafe`.
3. **Durable Audit Trail**: `scheduleAuditEvent()` (`functions/lib/hono/_shared/audit-helpers.js`) + static route declarations (`auditRouteDeclarations`) verified by automated QA gates.

---

## Request Tracing (`traceIdMiddleware`)

- Mounted globally in `functions/lib/hono/app.js` right after `logger()`.
- Accepts incoming `X-Trace-Id`, `X-Request-Id`, or `X-Amzn-Trace-Id` **only** after sanitization (`TRACE_ID_MAX_LENGTH = 128`, pattern `/^[\w.:@/-]+$/`) to prevent log injection and header/cache pollution; otherwise generates a fresh ID via `generateId()`.
- Access inside handlers/services via `c.get('traceId')`. Always include `traceId` in error logs and cross-service diagnostics.

---

## Structured Logging & Redaction Utilities

Use the repository's shared redaction primitives before logging payloads, request bodies, or diagnostic metadata:

- **Patterns (`functions/api/utils/sanitize.js`)**:
  - `SENSITIVE_KEY_PATTERN`: `/password|token|secret|cookie|authorization|jwt|api[-_]?key/i`
  - `PARTIAL_MASK_PATTERN`: `/email|phone|mobile/i`
  - `maskPartialValue(value)`: masks emails (`a***@domain`) and phone numbers (`13***89`).
- **Deep object masking (`functions/ai/data-masker.js`)**:
  - `maskSensitiveData(input)` recursively replaces keys matching `SENSITIVE_KEY_PATTERN` with `'[REDACTED]'`.
- **Bounded JSON serialization (`functions/ai/log-safe-serializer.js`)**:
  - `serializeLogSafe({ payload, maxLength = 2000 })` masks sensitive keys first and truncates oversized payloads (`{ serialized, truncated }`).
- **Audit metadata sanitization (`functions/lib/hono/_shared/audit-helpers.js`)**:
  - `sanitizeAuditData(input)` drops `SENSITIVE_KEY_PATTERN` keys and partially masks `PARTIAL_MASK_PATTERN` keys before persistence.

### Example

```js
import { serializeLogSafe } from '../../ai/log-safe-serializer.js';

const { serialized } = serializeLogSafe({
  payload: { traceId: c.get('traceId'), path: c.req.path, context },
  maxLength: 1000,
});
console.error('[OrderCreate] Failed:', serialized);
```

---

## What NOT to Log or Persist

**Never** log, emit in SSE errors, or store in audit/action-session tables:

- Environment secrets or credentials: `BASIC_PASS`, `JWT_SECRET`, `PASSWORD_PEPPER`, `CRON_SECRET`, `AI_API_KEY`, `TURNSTILE_SECRET_KEY`, `WECHAT_SECRET`, `SENTRY_DSN`, `S3_*`, `TG_Bot_Token`.
- Stored secret fields: `webhook.secret`, `config.webhook_secret`, `spaces.password`, `folders.password`, OAuth `client_secret` / authorization codes / tokens.
- Plaintext passwords or sensitive slots: sensitive AI Action slots persisted to `ai_action_sessions.slots_json` MUST be encrypted via `functions/ai/action-slot-crypto.js` (Web Crypto AES-GCM, fail-closed when secret is missing) and never stored in plaintext.
- Raw `Authorization`, `Cookie`, or `X-API-Key` HTTP headers.
- Unredacted, unbounded upstream HTTP error bodies (AI providers, ERP endpoints, webhook targets).
- Unsanitized user strings containing CR/LF control characters in single-line log prefixes.

---

## Audit Logging & Write-Route Coverage Contract

All mutating Hono routes (`POST`, `PUT`, `PATCH`, `DELETE`) and sensitive exports (`/api/{manage,v1}/audit-logs/export`) MUST satisfy the audit route contract:

1. **Declare every write route** using `declareAuditRoutes` / `declareAuditRoute` (`functions/lib/hono/_shared/audit-route-contract.js`) and export `auditRouteDeclarations` from the route module:
   ```js
   import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
   import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';

   export const auditRouteDeclarations = declareAuditRoutes([
     {
       method: 'POST',
       path: '/api/manage/example',
       domain: 'example',
       action: 'example.create',
       severity: 'normal',
       targetType: 'example',
     },
   ]);
   ```
2. **Schedule audit events on success** via `scheduleAuditEvent(c, { domain, action, targetType, targetId, summary, changes_json, metadata })`.
   - Do **not** use legacy `logAudit` helpers.
   - `scheduleAuditEvent` automatically extracts `actor_*`, `ip_address`, `user_agent`, `request_id` (`CF-Ray`), `trace_id`, sanitizes payloads, and wraps `waitUntil` safely.
3. **Failure auditing**: `errorHandler` automatically logs failed audited requests when `shouldAuditRequest(method, path)` is true and `c.get('auditFailureRecorded')` is not yet set; if a route records a custom failure audit event itself, call `setAuditFailureRecorded(c)` to prevent duplicate rows.
4. **Do NOT abuse exclusions**: avoid adding high-risk write routes to `functions/lib/hono/_shared/audit-route-exclusions.js`. Exclusions are strictly for non-mutating or explicitly justified internal endpoints.
5. **Mandatory verification gates** after touching write routes, auth, or audit code:
   ```bash
   pnpm qa:check-audit-route-coverage
   pnpm test:audit
   ```
   *(`pnpm test:audit` includes Vitest's `run` subcommand and exits automatically — `CI=1` is no longer required.)*
