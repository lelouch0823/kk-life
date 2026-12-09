# Error Handling

> Backend error hierarchy, HTTP status mapping, file-route responses, `waitUntil` safety, outbound SSRF/timeout guards, and Cloudflare Workers runtime limits.

---

## Overview

Hono routes (`functions/lib/hono/routes/**`) handle failures by **throwing typed `AppError` subclasses** and returning JSON via `c.json()` on success. The centralized `app.onError(errorHandler)` (`functions/lib/hono/middleware/errorHandler.js`) translates exceptions into consistent JSON envelopes, attaches `traceId`, reports to Sentry, and records failure audit events.

---

## Error Types (`functions/lib/hono/errors.js`)

| Class | HTTP Status | `code` | Intended Use |
|-------|------------:|--------|--------------|
| `BadRequestError` | `400` | `BAD_REQUEST` | Input/Zod validation errors, invalid state transitions, unsafe URLs |
| `UnauthorizedError` | `401` | `UNAUTHORIZED` | Missing/invalid/expired JWT, API key, or sales token |
| `ForbiddenError` | `403` | `FORBIDDEN` | Authenticated actor lacks OPA permission or resource ownership |
| `NotFoundError` | `404` | `NOT_FOUND` | Missing entity (or soft-deleted/inaccessible resource) |
| `ConflictError` | `409` | `CONFLICT` | Optimistic lock mismatch, `changes() = 1` assertion failure, duplicate unique constraint, idempotency conflict |
| `AppError` | custom (default `500`) | custom (`INTERNAL_ERROR`) | Base class for domain-specific status/code combinations |

### Standard Hono Error Envelope (`errorHandler`)

```json
{
  "success": false,
  "error": "面向客户端的安全提示文案",
  "code": "CONFLICT",
  "traceId": "<trace-id>"
}
```

- For `AppError` instances (or explicit `statusCode`), `err.message` is treated as client-safe business copy.
- For unexpected `>= 500` errors (non-`AppError`), `errorHandler` hides internal driver/runtime text and returns `'Internal Server Error'`.
- `stack` is included **only** when `c.env?.ENVIRONMENT === 'development'`.

---

## Database & Concurrency Error Mapping

- **Batch assertion rollback (`malformed json`)**:
  - `buildPreviousWriteAssertionStatement(db)` intentionally triggers SQLite `malformed json` when `changes() !== 1`.
  - Catch with `isPreviousWriteAssertionError(err)` (`functions/repositories/order/mutation-helpers.js`) and translate to `ConflictError` (409) or an explicit domain error — **never** let raw `malformed json` bubble up as HTTP 500.
- **SQLite constraint classification (`functions/lib/db/errors.js`)**:
  - Distinguish `UNIQUE constraint failed` (`ConflictError` 409) from `FOREIGN KEY`, `NOT NULL`, and `CHECK` failures (`BadRequestError` 400). Do not match generic `'constraint failed'` indiscriminately as a unique conflict.

---

## Hono Routes vs. Preserved File-Based Routes

- **Hono routes**: return `c.json({ success: true, data }, status)` (optionally using pure payload builders `paginatedList()` / `list()` from `functions/api/utils/response.js`) and throw `AppError` subclasses on failure.
- **Preserved Pages file-based routes** (`functions/file/[id].js`, `functions/api/{gallery,space,turnstile,cron}/*`): outside Hono's `errorHandler`, so use `jsonResponse()` / `success()` / `error()` from `functions/api/utils/response.js` inside explicit `try/catch` blocks, and never leak `err.stack` or raw D1 errors in responses.

---

## Async Side Effects (`waitUntil`) Double Guard

In Hono on Cloudflare Pages/Workers (and in Vitest unit tests where no Workers `ExecutionContext` exists), reading `c.executionCtx` can throw directly. Every `waitUntil` call MUST use a double guard:

```js
// Correct: guard executionCtx access AND attach .catch() to the promise
const job = Promise.resolve(runAsyncSideEffect()).catch((err) => {
  console.error('[SideEffect] Failed:', err);
});
try {
  c.executionCtx?.waitUntil(job);
} catch {
  // Outside Workers runtime (e.g. unit tests) — keep failure isolated
}
```

For audit writes, prefer `scheduleAuditEvent(c, ...)` / `getAuditScheduler(c)` (`functions/lib/hono/_shared/audit-helpers.js`), which already enforces this guard.

---

## Outbound Requests, SSRF & Stream Hygiene

All external `fetch()` calls (Webhooks, ERP sync, AI upstreams, external file proxy in `functions/file/[id].js`) MUST enforce:

1. **SSRF validation**: call `assertSafeExternalUrl(url)` (`functions/lib/hono/_shared/url-security.js`) — blocks non-HTTP(S), loopback, private IPv4/IPv6, and IPv4-mapped IPv6 addresses.
2. **Safe fetch options**: build options via `buildSafeExternalFetchOptions({ timeoutMs })` — sets `redirect: 'manual'` and an explicit `AbortSignal.timeout(timeoutMs)`.
3. **Cancel unread response bodies before retry/fallback**: Workers caps concurrent outbound connections; before switching AI models or retrying a failed upstream response, explicitly run `await response.body?.cancel().catch(() => {})`.
4. **Sanitize upstream errors**: never forward raw upstream `errorBody` or headers (such as `Set-Cookie`) verbatim to clients or SSE streams.
5. **Correct retry classification**: treat SSRF rejections and 4xx client errors (except `408` Request Timeout and `429` Too Many Requests) as terminal; treat `408`, `429`, `5xx`, and network timeouts as retryable.

---

## Cloudflare Workers Runtime & Idempotency Pitfalls

- **Never cache transient D1/KV errors as `false`**: catching a transient D1/KV failure and storing `false` in a module-level flag permanently degrades the isolate until restart.
- **No unbounded module-level state**: cap any in-memory `Map`/cache size and TTL; remember Workers isolates are ephemeral and non-shared across PoPs.
- **PBKDF2 iteration ceiling**: Cloudflare Workers `workerd` Web Crypto enforces a hard maximum of **`100,000`** iterations for PBKDF2 (higher values pass in Node Vitest but throw `NotSupportedError` in production). Never configure iterations above `100,000`.
- **Idempotent write commands (`runIdempotentCommand`)**:
  - Wrap all validation and execution after reserving an `in_flight` row in `command_idempotency` inside `try/catch` so failures always release resource locks and mark/release the reservation instead of stranding the key.
  - Remember `onSuccess` receives the **full response body** (e.g., `{ success: true, data }`), not the unwrapped `data` entity.
  - Ensure `resume` / finalize updates validate `meta.changes === 1` and converge cleanly to `committed`.
