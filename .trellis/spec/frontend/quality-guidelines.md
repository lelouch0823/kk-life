# Quality Guidelines

> Executable frontend quality, security, and testing contracts for `src/`.

---

## Overview

This document captures regression-tested frontend conventions enforced across Vue 3.5 SFCs, TypeScript composables/utilities, PWA service worker rules, and browser security boundaries. See [frontend/index.md](./index.md) for sibling guides on layout, components, hooks, state, and type safety.

### Mandatory Verification Gates

- `pnpm lint` (covers `.vue` and `.js` — does **not** parse `.ts`)
- `pnpm typecheck:frontend` (`vue-tsc --noEmit -p tsconfig.json` — mandatory gate for `.ts`)
- `pnpm test:unit:run`
- `pnpm qa:check-design-system`
- `pnpm qa:check-direct-protected-fetch`
- `pnpm build`

### Active Contracts

1. Automation Selectors On Composite Controls
2. Vue SFC Syntax Must Match ESLint Support
3. Audit Log Tables Render Display Fields
4. Operational Event UI Renders Display Labels
5. Chart.js Config Assembly Lives In Tested Helpers
6. Auth Request Abort Signals Preserve Timeouts
7. Protected APIs Use Auth Request Wrappers
8. PWA Runtime Cache Excludes Private APIs
9. New Tabs Use Noopener Protection
10. Member Self-Edit Locks Roles And Active Status
11. Owner Hierarchy UI, Role Templates With Custom Permissions, And Read-Only Order Surface

---

## Convention: Automation Selectors On Composite Controls

**What**: Composite inputs must expose stable `data-testid` hooks on a predictable wrapper, while automation should select the real interactive element by its ARIA role inside that wrapper.

**Why**: Components such as `Select` render a wrapper, a trigger, and teleported options. Treating every trigger or option as a generic `button` caused false smoke-test timeouts when the component correctly used `role="combobox"` and `role="option"`.

**Example**:

```js
const select = page.getByTestId('product-import-spec-column-0');
const trigger = select.getByRole('combobox');
const triggerId = await trigger.getAttribute('id');

await trigger.click();
await page
  .locator(`[data-select-id="${triggerId}"]`)
  .getByRole('option', { name: '颜色', exact: true })
  .click();
```

**Checklist**:

- Forward attrs such as `data-testid` intentionally when a component uses `inheritAttrs: false`.
- Prefer `getByRole('combobox')`, `getByRole('option')`, `getByRole('textbox')`, etc. over broad button/text selectors.
- For teleported popovers, bind a stable relationship such as `data-select-id="<trigger-id>"` and scope option selection to that popover.
- After debounced search/filter input, wait for the relevant API response or visible row before asserting detail content.

---

## Convention: Vue SFC Syntax Must Match ESLint Support

**What**: Do not add TypeScript-only syntax inside `.vue` files while the project ESLint stack lacks a TypeScript parser for SFC scripts.

**Why**: The current `pnpm lint` command runs ESLint across `src/**/*.vue` with the JavaScript parser. TypeScript constructs such as `defineProps<T>()`, `defineEmits<T>()`, `interface`, `as` assertions, typed parameters, `Record<string, string>`, and `import type` make lint fail with parsing errors even if Vite can compile them.

**Required pattern**:

```js
const props = defineProps({
  orderId: { type: String, required: true },
  initialItems: { type: Array, default: null },
});

const emit = defineEmits(['updated']);
```

**Checklist**:

- Use runtime `defineProps({ ... })` and `defineEmits([...])` in `.vue` files.
- Keep SFC helper maps and function signatures as plain JavaScript.
- If the project adopts TypeScript SFC syntax later, add and validate the matching ESLint parser/config in the same change.

---

## Convention: Audit Log Tables Render Display Fields

**What**: Audit log UI must render normalized display fields from `src/utils/audit-log.ts` instead of raw backend codes.

**Why**: Backend audit fields such as `action`, `target_type`, `changes_json`, and `metadata_json` are storage/filtering contracts. Showing raw values like `admin.auth.login`, `purchase_order.item.delete`, or JSON blobs leaks implementation detail into the admin UI.

**Required pattern**:

```js
logs.value = (json.data || []).map((row) => normalizeAuditRow(row));
```

Render:

```vue
{{ row.action_display }}
{{ row.target_display }}
{{ row.details_display }}
```

Use raw fields only for behavior that needs backend contracts, such as action filtering, badge tone selection, or debug titles:

```js
{ value: action, label: formatAuditAction(action) }
```

**Checklist**:

- Add or update mappings in `src/utils/audit-log.ts` when introducing new audit action families.
- Keep action filter option `value` as the raw action code, but show a friendly `label`.
- Keep detail formatting resilient to malformed legacy JSON.
- Add regression tests in the audit behavior tests when changing action, target, summary, or details display.

---

## Convention: Operational Event UI Renders Display Labels

**What**: Admin-facing operational pages must not render backend event codes, consumer statuses, run modes, environments, or raw JSON responses as the default user experience.

**Why**: Fields such as `event_type`, `consumer_name`, outbox job `status`, backup restore `mode`, and restore/replay response objects are backend contracts. Showing values like `purchase_receipt_recorded`, `notification · failed`, `dry_run`, or JSON dumps makes operational workflows harder to scan and leaks implementation detail.

**Required pattern**:

```js
import { formatDomainEventType, formatConsumerJobLabel } from '@/utils/event-display';
```

Render display values:

```vue
{{ formatDomainEventType(event.event_type) }}
{{ formatConsumerJobLabel(job) }}
```

Use structured summary rows for result objects:

```js
const replayResultRows = computed(() => buildReplayResultSummaryRows(props.lastReplayResult));
```

Raw values may still be used for API filters, badge tone selection, IDs, titles, or debug-only affordances.

**Checklist**:

- Add new backend event labels to `src/utils/event-display.ts` when exposing an event to Outbox, Webhook, notifications, or inventory movement UI.
- Keep filter option `value` as the backend contract, but show a friendly `label`.
- Render replay/restore results as summary rows instead of default `<pre>{{ JSON.stringify(...) }}</pre>`.
- Unknown enum values must degrade to readable text, not raw snake_case/dotted codes.
- Add focused component or formatter tests when changing event, consumer, mode, environment, or result summaries.

---

## Convention: Chart.js Config Assembly Lives In Tested Helpers

**What**: Views that render Chart.js charts should keep DOM refs, instance creation, and destroy lifecycle in the Vue SFC, but move data normalization, theme palette resolution, status labels, and Chart.js config object construction into a utility module.

**Why**: Large inline chart configs make dashboards expensive to change and hard to test. Keeping pure assembly logic in helpers lets unit tests cover labels, values, CSS token fallbacks, responsive options, and user-facing enum labels without mounting the full page.

**Required pattern**:

```js
import {
  buildSalesTrendChartConfig,
  createLineChartGradient,
  getDashboardChartPalette,
} from '@/utils/dashboard-charts';

const canvas = salesTrendChartRef.value;
const ctx = canvas.getContext('2d');
const palette = getDashboardChartPalette();

charts.salesTrendChart = new Chart(
  ctx,
  buildSalesTrendChartConfig({
    data: salesTrendData.value,
    t,
    palette,
    backgroundColor: createLineChartGradient(ctx, palette.primary),
    isMobile: window.innerWidth < 640,
  })
);
```

**Checklist**:

- Use Vue `ref` canvas handles instead of `document.getElementById` in views.
- Destroy existing Chart instances before recreating them and reset the stored instance to `null`.
- Keep `.vue` scripts plain JavaScript; put TypeScript helper types in `.ts` utility files.
- Reuse shared display helpers such as `formatOrderStatusLabel` for chart labels instead of duplicating enum maps in the view.
- Add focused utility tests for chart series shaping, status labels, color fallbacks, and responsive config differences.

---

## Convention: Auth Request Abort Signals Preserve Timeouts

**What**: Protected frontend requests must keep both logout abort behavior and request timeout behavior active, even when a caller supplies its own `AbortSignal`.

**Why**: Passing a caller signal straight through `authFetch()` can bypass global logout cancellation or disable the timeout path in `request()`. That leaves protected requests alive after logout or allows hung requests to wait forever.

**Required behavior**:

```ts
await authFetch('/api/manage/example', {
  signal: localAbortController.signal,
  timeout: 30000,
});
```

The request must abort when any of these happens:

- The caller aborts `localAbortController`.
- Logout aborts the shared auth controller.
- The configured timeout expires.

**Checklist**:

- Compose caller and auth/logout signals before calling `request()`.
- In `request()`, compose the supplied signal with the timeout controller instead of skipping timeout when `options.signal` exists.
- Convert only timeout-triggered aborts to `AppError` with `code = 'TIMEOUT'`; preserve caller/logout aborts as abort errors.
- Add focused tests for timeout-with-signal and logout-with-caller-signal behavior when changing request wrappers.

---

## Convention: Protected APIs Use Auth Request Wrappers

**What**: Admin/protected frontend calls to `/api/manage/*` or other cookie-authenticated routes must go through `authFetch`, `authFetchJson`, or a composable that wraps them.

**Why**: Direct `fetch()` can bypass shared 401 auth-state reset, timeout behavior, abort handling, and protected-fetch QA guards.

**Required pattern**:

```js
const { authFetchJson } = useAuth();
const result = await authFetchJson('/api/manage/products');
```

**Forbidden pattern**:

```js
await fetch('/api/manage/products', { credentials: 'include' });
```

**Checklist**:

- Use direct `fetch()` only for public/token endpoints or documented browser-only fetches.
- Run `pnpm qa:check-direct-protected-fetch` after touching request code.
- Add a focused component/composable test when migrating direct protected calls to wrappers.

---

## Scenario: PWA Runtime Cache Excludes Private APIs

### 1. Scope / Trigger

- Trigger: Any change to `vite.config.js` Workbox `runtimeCaching`, service-worker registration, or frontend API cache policy.

### 2. Signatures

- Config surface: `VitePWA({ workbox: { runtimeCaching: [...] } })`.
- Protected endpoint classes: `/api/manage/*`, `/api/v1/auth/*`, `/api/notifications*`, and other cookie-authenticated user/admin data.

### 3. Contracts

- Private API responses must not be cached by the service worker.
- Runtime caches may include static assets and explicitly public, share-token-safe resources only.
- If a public API is cached, its route pattern must be narrow and documented in the same change.

### 4. Validation & Error Matrix

- Broad `/\/api\/.*$/` runtime cache -> reject in review.
- Cache-first/network-first private API route -> reject in review.
- Narrow public route with bounded TTL and tests -> acceptable.

### 5. Good/Base/Bad Cases

- Good: cache `/file/*` or an explicitly public immutable endpoint with a short TTL and a test.
- Base: no API runtime caching.
- Bad: cache every `/api/*` response for five minutes.

### 6. Tests Required

- Add or update a config test asserting private API routes are not present in Workbox runtime caches.
- Run `pnpm build` after PWA config changes.

### 7. Wrong vs Correct

#### Wrong

```js
{ urlPattern: /\/api\/.*$/i, handler: 'NetworkFirst' }
```

#### Correct

```js
// No broad API cache. Add only narrow public endpoint patterns when needed.
runtimeCaching: [/* static/public-only entries */]
```

---

## Convention: New Tabs Use Noopener Protection

**What**: New browser tabs/windows opened from app code must use `noopener,noreferrer` semantics.

**Why**: User-controlled file/share/report URLs opened with `_blank` can otherwise retain access to `window.opener`.

**Required pattern**:

```ts
openInNewTab(url);
```

or for anchors:

```vue
<a :href="url" target="_blank" rel="noopener noreferrer">...</a>
```

**Checklist**:

- Search for `window.open` and `target="_blank"` when adding new tab behavior.
- Prefer the shared browser helper for imperative opens.
- Add a helper test when changing new-tab security behavior.

---

## Convention: Member Self-Edit Locks Roles And Active Status

**What**: When editing the currently signed-in account in member management (`src/views/Members.vue` -> `src/components/member/MemberFormModal.vue`), the UI must lock role selection, store scope selection, and the active-status toggle as read-only with an explicit explanation, hide destructive self-actions in the action sheet, and omit protected permission/status fields from the submitted payload.

**Why**: Even though backend routes enforce self-mutation and Last-Admin guards, rendering interactive role/active controls for the current user creates a deceptive UX (looking like a super admin can self-demote to sales) and risks sending fields that trigger backend errors or unintended session invalidation when editing basic profile fields.

**Required pattern**:

```vue
<MemberFormModal
  v-model="showFormModal"
  :member="editingMember"
  :stores="stores"
  :is-self="isSelfMember(editingMember)"
  :is-global-admin="isGlobalAdmin"
  :is-delegated-store-manager="isDelegatedStoreManager"
  :submitting="submitting"
  @submit="handleFormSubmit"
/>
```

And inside `MemberFormModal.vue`:

```js
// Self-edit submits profile/password only; never submits assignments/primaryStoreId/isActive/mustChangePassword.
const payload = {
  name: form.name.trim(),
  username: form.username.trim() || undefined,
  phone: form.phone.trim() || null,
  email: form.email.trim() || null,
};
if (!props.isSelf) {
  payload.primaryStoreId = primaryStoreId;
  payload.assignments = assignments;
  payload.mustChangePassword = form.mustChangePassword;
  if (isEdit.value) {
    payload.isActive = form.isActive;
  }
}
```

**Forbidden pattern**:

```js
// Always emitting assignments and isActive even when editing the current user.
emit('submit', { name: form.name, assignments, isActive: form.isActive });
```

**Checklist**:

- Pass `:is-self="isSelfMember(editingMember)"` from `Members.vue` to `MemberFormModal.vue`.
- Disable role buttons, store scope buttons, and active-status checkbox when `isSelf` is true, and show a clear bilingual notice explaining the handover rule.
- Hide self-disable, self-delete, and self force-logout from the member list action sheet (self session revocation belongs in personal account security / `/api/v1/auth/logout-all`).
- Add component unit tests covering both `isSelf: true` (locked controls + omitted payload fields) and `isSelf: false` (normal role/active editing).

---

## Convention: Owner Hierarchy UI, Role Templates With Custom Permissions, And Read-Only Order Surface

**What**: Member management (`Members.vue` + `MemberFormModal.vue`), backup management (`BackupSettings.vue` + `BackupRestoreDialog.vue`), and order management (`OrderManager.vue` + `OrderWorkflowModal.vue` + `OrderDetail.vue`) must reflect Owner-only boundaries, role-template + incremental direct `permissions` editing, and `orders:read` vs `orders:manage` read-only separation.

**Why**: Hiding non-permitted controls in the UI prevents confusing 403 errors (ordinary `admin` attempting to edit Owner/peer `admin` or restore backups, or `orders:read`-only buyers clicking write buttons), while showing template-included permissions alongside incremental custom grants makes permission composition transparent and auditable.

**Required pattern**:

- Pass `:is-owner="isOwner"` to `MemberFormModal.vue`; only expose the `admin` role template option when `isOwner` is true (or read-only when viewing an existing admin).
- In `MemberFormModal.vue`, render an optional collapsible "Custom Extra Permissions" section for global-role members (loaded from `/api/v1/permissions`), displaying template-granted permissions as checked/disabled and only emitting truly incremental direct permissions in `payload.permissions` (never emitting `admin:full` or `users:write` for non-Owner actors, and always omitting `permissions` on `isSelf`).
- In `Members.vue`, show an Owner badge on `row.isOwner`, hide management actions on Owner and peer `admin` rows for ordinary `admin`, and offer password-confirmed "Transfer Ownership" exclusively to Owner on active peer `admin` rows.
- In `OrderManager.vue` and `OrderDetail.vue`, gate the route on `orders:read` and gate all mutations/exports on `hasPermission('orders:manage')`.
- In backup UI (`BackupSettings.vue` and `BackupRestoreDialog.vue`), hide/disable destructive restore actions for non-Owner admins with a clear Owner-only notice banner; backup deletion (`DELETE /api/manage/backups/:filename`) is currently backend-only and must likewise gate on `isOwner` if ever exposed in UI.

**Checklist**:

- Verify `Members.vue` refreshes `currentUser` and effective OPA permissions via `checkAuth()` + `loadPermissions({ force: true })` immediately after ownership transfer.
- Keep `zh-CN` and `en` locale keys symmetric (`pnpm qa:check-i18n`).
- Add focused component tests for `MemberFormModal.vue` (Owner vs ordinary `admin` role options, template + custom direct `permissions` emission, and `isSelf` lock).

---

## E2E Isolation And Destructive-Seed Guardrails (`e2e/new-features/`)

- Default `pnpm test:e2e` (`playwright.config.ts`, `testDir: './e2e'`) MUST carry `testIgnore: ['**/new-features/**']` and only run `e2e/smoke`. Never let suites that run `seed-local.mjs` in `beforeAll`/`globalSetup` be swept into default smoke runs.
- Run the new-features suites exclusively via **`pnpm test:e2e:new-features`** (`run-e2e-features.mjs` + `playwright.e2e-features.config.ts`), which uses its own port (default `18788`, never a developer server on `8787`), its own persist directory (`.wrangler/state-e2e` via `--persist-to`), explicit test-only secrets (`e2e-env.mjs`, never requiring `.dev.vars` or hardcoding a mismatched `CRON_SECRET`), and a self-restoring temporary `wrangler.toml` `[ai]` adjustment that is restored only after workerd exits.
- `seed-local.mjs` MUST fail closed unless `ALLOW_DESTRUCTIVE_E2E_SEED === '1'` AND refuse `.wrangler/state` (default developer D1); it automatically applies local migrations to `E2E_PERSIST_DIR`, inserts seed users with `is_owner = 0` (never collides with `idx_users_single_owner`), and cleans temp SQL/PNG directories in `try/finally`.
- `drainOutbox` retry loops must re-issue HTTP requests on retry (never re-parse `res.clone()` inside a loop whose branches both `break`) and read `CRON_SECRET` from shared E2E env. `bootstrap-auth` cookie `domain`/`secure` derive from `BASE_URL`; storageState files persist cookies only (`origins: []`).
- E2E assertions must never hardcode wall-clock calendar months (`month: 12`, `factor: 1.38` — read `SEASONAL_CATEGORY_PROFILES` for current CN month), must assert freshly computed variables after retries (not pre-retry snapshots), must mock only valid backend enums (`signalType` in `new_arrival | promotion | stockout | price_anchor | trend | other`, never fake enums masked by title keywords), and must poll audit rows for all expected action types rather than breaking early at count `>= 2`.
