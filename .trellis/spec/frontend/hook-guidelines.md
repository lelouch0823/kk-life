# Hook Guidelines

> How hooks are used in this project.

---

## Overview

Composables in `src/composables/` follow `use*` naming and are plain functions
returning refs/handlers — no component-bound lifecycle magic. The contracts
below were captured from the round-3 UI/UX audit (2026-11); each one bit a real
bug.

---

## useI18n: Missing-Key Semantics (read before touching t())

`src/composables/useI18n.ts` resolution chain:
`current locale → zh-CN (hardcoded base) → caller fallback → raw key path`.

Three consequences that have all shipped as bugs:

### 1. `t('key') || '中文'` is dead code

Missing keys return the raw path — always truthy — so the `||` branch never
fires. **Never write `t(key) || 'fallback'`.** If you want a fallback, use the
second argument: `t('key', 'fallback')`. (44 occurrences were removed in the
round-3 audit.)

### 2. Probing for a missing key: compare against the raw key, not `t(key, '')`

```ts
// Wrong: useI18n returns a STRING fallback when the key is missing,
// so t(key, '') === '' for missing AND valid-empty keys alike
const label = t(`audit.actions.${raw}`, '') || heuristic();

// Correct: no fallback → missing keys return the raw path
const text = t(`audit.actions.${raw}`);
const label = text && text !== raw ? text : heuristic();
```

Helpers implementing this pattern: `lookupAuditLabel` (`src/utils/audit-log.ts`),
`lookupEventLabel` (`src/utils/event-display.ts`), `getCurrencyLabel`
(`src/constants/currency.ts`).

### 3. Dynamic keys are legal, but the tree must exist on BOTH locales

`t(`order.statuses.${status}`)` style keys are checked against the locale
trees. `src/locales/__tests__/locale-parity.test.js` guards zh-CN/en structural
parity — when adding keys, add them to BOTH locale packs or the test fails.

> **Warning (test mocks)**: modules may call `useI18n()` at module top level
> (e.g. `api-helpers.ts`). In tests, mocks consumed by such module-level calls
> must be created inside `vi.hoisted()` — a plain top-level `const mockT = vi.fn()`
> is still in TDZ when the mock factory runs (broke `useSpaces.test.js`).

---

## HTTP Layer: `authFetch` Throws on Non-2xx — Don't Re-Check

**Contract**: `src/utils/http-core.ts` `authFetch` throws an `AppError`
(carrying `.status`, `.data`) for any non-2xx response.

- `if (res.ok)` checks after `authFetch` are redundant noise; the `catch`
  path is the error path.
- User-facing fallback strings must be i18n: `t('common.error.requestFailed')`
  etc. — never bare `'请求失败'` (api-helpers had this bug; AppError.message
  flows straight into toasts).
- Extract messages for toasts via `extractErrorMessage(e, t('common.networkError'))`.

---

## useToast: Durations Are Per-Type

`useToast.ts` defaults: `error` 6000ms, `warning` 4000ms, `success`/`info`
3000ms. Passing an explicit duration overrides the default. Type strings are
normalized (`danger`→`error` etc.) — don't invent new types; the container
maps icon + semantic color from the normalized type.

---

## Downloads: Use `triggerBlobDownload`, Never Hand-Roll

`src/utils/download.ts` is the only sanctioned blob-download path:

```ts
import { triggerBlobDownload } from '@/utils/download';
const blob = await (await authFetch(url)).blob();
triggerBlobDownload(blob, res.headers.get('Content-Disposition'), 'fallback.csv');
```

**Why**: hand-rolled `/filename="?(.+)"/` regexes captured the trailing quote
of `filename="orders.csv"` — every exported file was named `orders.csv"`.
The util also decodes RFC 5987 `filename*=UTF-8''...`.

---

## Batch Actions: Payload Shape Is Backend-Contracted

`useOrders.batchAction(ids, action, { value, reason })` — for `action: 'status'`
the target status MUST go in `value`; the backend
(`assertValidBatchStatusAction`) rejects otherwise. Historically the status was
passed as `reason` and the entire batch-status feature was unusable. Response
shape is `{ success, message, warning? }` — **no `data` field**; success is a
boolean, partial-sync failures surface via `warning` (show a warning toast).

---

## Common Mistakes

| Mistake | Symptom | Fix |
|---|---|---|
| `t(key) \|\| 'fallback'` | fallback unreachable | `t(key, 'fallback')` |
| `t(key, '')` to probe missing keys | probe always "hits" | compare `t(key) !== key` |
| Non-hoisted test mocks for `useI18n` | TDZ ReferenceError | `vi.hoisted()` |
| `res.ok` after `authFetch` | dead check | handle in `catch` |
| Hand-rolled Content-Disposition regex | trailing-quote filenames | `triggerBlobDownload` |
| Silent `catch {}` around writes | lost user data, no signal | toast via `extractErrorMessage` |
| New locale key in one language pack | parity test fails / raw key shown | add to zh-CN AND en |
