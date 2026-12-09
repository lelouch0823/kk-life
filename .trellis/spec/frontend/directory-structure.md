# Directory Structure

> How frontend code (`src/`) is organized in `kk-life v2.0.0`.

---

## Overview

The web frontend is a single-page application built with Vue 3.5 (`<script setup>`), Vite 6, Vue Router 4, Tailwind CSS v4 (`@tailwindcss/vite`), and `vite-plugin-pwa`.
There is **no `src/pages/` multi-page directory** — the sole HTML entry is `index.html` → `src/main.ts` → `src/App.vue`.

---

## Directory Layout

```text
src/
├── main.ts                 # SPA bootstrap (router, styles, global error hooks)
├── App.vue                 # Root shell
├── config/
│   └── admin-features.ts   # Single source of truth for admin routes, sidebar, command palette & permissions
├── router/
│   └── index.ts            # Full route table (/login, /gallery/:token, /space/:token, /sales/:token/*, /admin/*)
├── layouts/
│   └── AdminLayout.vue     # Admin shell with <keep-alive :max="10"> keyed by route.path
├── views/                  # Route-level page components (Admin, Sales, Public)
├── components/
│   ├── ui/                 # Core UI primitives (AppIcon, AppButton, AppInput, AppTable, Select, Modal, Lightbox, ...)
│   └── <domain>/           # Domain-scoped feature components (order/, product/, pricing/, dashboard/, ...)
├── design-system/
│   ├── composed/           # Composed blocks (PageHeader, ActionBar, SurfaceSection, MetricTile, ...)
│   ├── patterns/           # Page shells (DashboardShell, ManagementListShell, WorkflowDetailShell, ...)
│   └── toneContract.ts     # Re-exports canonical tone mapping from src/utils/tone-contract.ts
├── composables/            # Global singleton composables & reusable domain hooks (useAuth, useResource, ...)
├── utils/                  # Transport (http-core.ts, idempotency.ts, app-error.ts), formatters, browser helpers
├── styles/
│   ├── main.css            # Tailwind v4 entrypoint importing all token files
│   └── tokens/             # primitive.css, semantic.css, themes.css, motion.css, charts.css
└── locales/
    ├── zh-CN/              # Modular Chinese dictionaries (kept in strict key parity with en/)
    └── en/                 # Modular English dictionaries (verified by locale-parity.test.js)
```

---

## Module Organization

### Convention: Admin Feature Manifest

Admin management-page entry metadata lives in `src/config/admin-features.ts`.

Use this manifest as the source of truth for:

- Vue Router admin child routes via `createAdminFeatureRoutes()`
- sidebar navigation via `getSidebarAdminFeatures()`
- command-palette navigation via `getCommandAdminFeatures()`
- route-path and recent-entity helpers such as `getAdminFeaturePath()` and `getAdminFeatureByEntityType()`

When adding or changing an admin feature, update the manifest first, then consume the exported helpers. Do not duplicate route path, route name, permission, title key, icon, or navigation keywords in `src/router/index.ts`, `src/components/layout/Sidebar.vue`, or `src/composables/useCommandPalette.ts`.

Good:

```ts
const routes = createAdminFeatureRoutes();
const menuItems = getSidebarAdminFeatures();
```

Bad:

```ts
// Re-declares a feature already present in admin-features.ts.
{ path: 'products', name: 'Products', permission: 'products:manage' }
```

Tests required:

- `src/config/__tests__/admin-features.test.ts` must cover uniqueness, router record generation, sidebar/command filtering, and entity recent-view mapping.

---

## Naming Conventions

- **Vue components & views**: `PascalCase.vue` (e.g., `OrderForm.vue`, `InventoryDashboard.vue`, `AppTable.vue`).
- **Composables**: `camelCase.ts` prefixed with `use` (e.g., `useAuth.ts`, `useResource.ts`, `useNotifications.ts`).
- **Utilities & configs**: `kebab-case.ts` (e.g., `http-core.ts`, `admin-features.ts`, `tone-contract.ts`).
- **Tests**: co-located under `__tests__/` as `*.test.ts` or `*.test.js`.
- **No duplicate extensions**: never introduce sibling `foo.js` and `foo.ts` files for the same module.

---

## Reference Examples

- Feature manifest & routing: `src/config/admin-features.ts`, `src/router/index.ts`
- Design system layering: `src/styles/main.css`, `src/components/ui/`, `src/design-system/patterns/ManagementListShell.vue`
- Transport & error boundary: `src/utils/http-core.ts`, `src/utils/app-error.ts`
