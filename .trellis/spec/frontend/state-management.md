# State Management

> How local, global, and server state are managed in `src/` without Pinia or Vuex.

---

## Overview

The frontend deliberately avoids Pinia/Vuex. State is split across four lightweight mechanisms using Vue 3 Composition API:

1. **Local component state**: `ref` / `reactive` / `computed` inside `<script setup>` for transient UI state (filters, modal visibility, form inputs).
2. **Global singleton composables**: module-scoped reactive refs exposed via composables under `src/composables/` (`useAuth`, `useAccessControl`, `useI18n`, `useTheme`, `useToast`, `useNotifications`, `useUploadQueue`, `useAI`, `useRecentViews`, `useCommandPalette`, `useAppRefreshBus`).
3. **Scoped portal state**: `provide('salesContext', ...)` / `inject(...)` for sales-portal sub-routes sharing token-scoped context.
4. **Server / list state**: `src/composables/useResource.ts` for paginated lists with in-memory LRU caching, backoff retries, and read/write `AbortController` separation.

---

## Lifecycle & Keep-Alive Rules

- `src/layouts/AdminLayout.vue` caches visited admin pages via `<keep-alive :max="10">` keyed by `:key="route.path"`.
- Any timer (`setInterval`), `MutationObserver`, or `useAppRefreshBus` subscription inside a kept-alive view **must** be started and stopped in paired `onActivated` / `onDeactivated` hooks (and guarded against duplicate initial fetches when `onMounted` and `onActivated` fire back-to-back).
- Wrap async request cancellation cleanly: guard `finally` cleanup (`loading.value = false`, `isStreaming.value = false`, clearing `abortController`) by request sequence ID or current controller identity so an aborted older request cannot clobber a newer in-flight request's state.
- Reset error boundaries on navigation by binding `:reset-key="route.fullPath"` on `AppErrorBoundary`.

---

## Convention: Global Polling Has One Owner

**What**: Shared frontend polling state must track which composable instance started the interval. Passive consumers may read shared state, but they must not stop a poller they did not start.

**Why**: Composables such as `useNotifications()` are used by long-lived owners and transient readers. If every caller registers `onScopeDispose(stopPolling)`, unmounting a passive reader can clear the shared interval while the owning header or sales portal is still mounted.

**Required behavior**:

```ts
const ownerId = Symbol('poll-owner');

const startPolling = () => {
  if (pollInterval) return;
  pollingOwner = ownerId;
  pollInterval = setInterval(fetchLatest, interval);
};

const stopPolling = () => {
  if (pollingOwner !== ownerId) return;
  stopActivePolling();
};
```

**Checklist**:

- Store owner identity when a global interval is created.
- Scope-dispose only the interval owned by that composable instance.
- Keep internal forced stops for authorization failures or mode resets when the global poller must stop regardless of owner.
- Add a regression test where a transient consumer unmounts while the owner-started interval continues polling.
