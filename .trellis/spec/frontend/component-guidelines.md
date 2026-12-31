# Component Guidelines

> How components are built in this project.

---

## Overview

Vue 3 `<script setup>` + Tailwind 4 (CSS-variable tokens) on top of a design system:
base primitives in `src/components/ui/`, composed pieces in `src/design-system/`.
Most rules below were validated in the round-3 UI/UX audit (2026-11); treat them
as executable contracts, not style preferences.

---

## Overlays: Always Use the Base `Modal` / `Lightbox`

**What**: Any full-screen overlay (dialog, drawer, lightbox) MUST be built on
`src/components/ui/Modal.vue` / `Lightbox.vue`. Never hand-roll
`<Teleport><div class="fixed inset-0 z-50">`.

**Why**: The base components provide, as a unit:
- dynamic z-index via `useModalStack` (BASE=100, STEP=10) — hand-rolled `z-50`
  renders **below** any open `Modal` (z ≥ 100) and is invisible
- Esc only closes the top-of-stack modal; consumed keys (`defaultPrevented`)
  are skipped so inner dropdowns don't cascade-close the form
- focus trap + focus restore + body scroll lock (ref-counted)

**Wrong vs Correct**:

```vue
<!-- Wrong: invisible under any open Modal; Esc hits the parent instead -->
<Teleport to="body">
  <div v-if="open" class="fixed inset-0 z-50">...</div>
</Teleport>

<!-- Correct: inherits stacking, Esc layering, focus management -->
<Modal :model-value="open" size="6xl" :labelled-by="titleId" @update:model-value="...">
```

**Contract**: if a modal is dismiss-unsafe (one-time secret display, loading
state), pass `:closable="false"` / `:close-on-backdrop="false"` explicitly —
do not rely on consumers to press the right button.

---

## Double-Submit Protection: Parent Drives the Loading State

**Problem**: `emit('submit')` is synchronous. A child that flips its own
`submitting` ref around the emit only shows loading for one frame and cannot
block a double click.

**Correct**:

```vue
<!-- Child: forward a parent-driven prop to AppButton -->
<AppButton :text="t('common.save')" :loading="parentSubmitting" :disabled="parentSubmitting" @click="handleSubmit" />
```

```ts
// Parent: owns the in-flight flag; resets in finally
const formSubmitting = ref(false);
const handleFormSubmit = async (data) => {
  if (formSubmitting.value) return;
  formSubmitting.value = true;
  try { /* POST */ } finally { formSubmitting.value = false; }
};
```

Seen broken in: `Customers.vue` (duplicate customers), `CategoryFormModal.vue`
(fixed via `parentSubmitting`). New forms must follow the parent-driven pattern.

---

## AppInput: It Emits Strings (Even for `type="number"`)

**Contract**: `AppInput.handleInput` emits `event.target.value` — always a
string. Backend schemas use `z.number()`, so raw v-model payloads 400.

- Numeric semantics: add the `numeric` prop → emits `Number(raw)` when finite,
  `''` for empty, keeps the raw string for illegal intermediates (`"1e"`).
- Belt-and-braces: normalize payloads at submit
  (`normalizePoNumericValue` in `src/utils/purchase-order-request.ts`),
  and delete optional number fields when empty (`''` → omit, not `''`).

```ts
// Optional numeric field: '' must be REMOVED, z.number() rejects ''
if (raw === '' || raw == null) delete payload[key];
```

---

## AppTable: Row-Level Styling Goes Through `rowClass`

- Prop: `rowClass` accepts a function `(row) => string` or a fixed string.
- There is **no** `#row` slot — a `<template #row>` in a consumer is silently
  dead markup (this shipped once in `StocktakeManager.vue`).
- Row-level highlight classes must not fight the row hover class
  (`hover:bg-(--bg-hover)/70`); use e.g. `bg-danger/5`.

---

## Charts (Chart.js): Destroy Before Reuse

**Problem**: Chart.js owns its canvas exclusively. A second `new Chart(ctx)`
on the same canvas throws `Canvas is already in use` — polling / theme
switch / manual refresh then break permanently.

```ts
// src/composables/useStatsCharts.ts — acquireChartContext
Chart.getChart(canvas)?.destroy();
const ctx = canvas.getContext('2d');
```

- Theme changes: rebuild via `useChartTheme(callback)` (`src/composables/useChartTheme.ts`),
  never a hand-rolled MutationObserver (Dashboard missed it once).
- Wrap chart creation in try/catch — `setTimeout`/observer callbacks run
  outside the caller's try block.

---

## keep-alive Key: `route.path` Only

`AdminLayout.vue` keys the cached component by `route.path`. `route.fullPath`
rebuilds the entire page on any query change (`?id=`, `?edit=`, `?salesperson=`)
— list refetch, scroll loss, cache eviction. Pages consume query params via
`onMounted` reads + watchers (`immediate: true` where mount-time handling is
needed). Also: **no HTML comments inside `<keep-alive>`** — the compiler counts
them as children and throws `expects exactly one child component`.

**Timers / polling inside keep-alive views**: any component mounted inside a
cached page (e.g. `OrderPreorderTriagePanel` inside `PurchaseOrders.vue`) MUST
handle `onDeactivated` (clear timer and abort in-flight requests) and
`onActivated` (resume timer / refresh), not rely only on `onBeforeUnmount`.
Prefer self-rescheduling `setTimeout` over `setInterval` so polling can back off
on consecutive errors (5s normal, up to 60s) and never starts when `loading` is
already true; in async `finally`, release `loading` for the latest `seq` regardless
of whether the latest request was `silent` (a silent load superseding a non-silent
one must never leave `loading === true` stuck). For cross-item preview state (sales
precheck, procurement advice card), never display stale results under a new
product's name — track the submitted payload signature (`resultSignature`) and
only render when it matches the current target, and clear cached data when
`currentItem` changes while collapsed.

---

## Accessibility Minimums (audit-enforced)

- Icon-only `<button>`/`AppButton` → `:aria-label="t(...)"` (close: `common.close`).
- Clickable `div`/card → `role="button"` (or `checkbox`) + `tabindex="0"` +
  `@keydown.enter.prevent` + `@keydown.space.prevent`.
- Self-drawn checkbox → `role="checkbox"` + `:aria-checked`.
- `AppInput` already wires `aria-invalid` / `aria-describedby` — pass `error`
  / `hint` props instead of rendering error text manually.
- Tab-like UI → `role="tablist"/"tab"` + `:aria-selected` + roving `tabindex`
  (see `SpaceDetailModal.vue`).
- `index.html` viewport must NOT set `user-scalable=no` / `maximum-scale`
  (WCAG 1.4.4).
- Toast layer: `z-[11000]` (above AI-widget fullscreen `10000`); custom
  floating layers must be inventoried against `useModalStack` ranges first.

---

## Common Mistakes

| Mistake | Symptom | Fix |
|---|---|---|
| `t('key') \|\| '中文'` | fallback never fires | delete the `\|\|` branch (see hook-guidelines) |
| `#row` slot on AppTable | highlight never renders | use `:row-class` |
| Local `submitting` around `emit` | double POST | parent-driven prop |
| Hand-rolled `fixed z-50` overlay | invisible under Modal | use `Modal` |
| `AppButton` with `icon="x"` | icon silently missing (no such prop) | use `#icon-left` slot |
| `v-for :key="index"` with media | wrong image reused | key by `id ?? url` |
