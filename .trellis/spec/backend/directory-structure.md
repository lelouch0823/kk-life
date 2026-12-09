# Directory Structure

> How backend code (`functions/`) and shared pure utilities (`shared/`) are organized in `kk-life v2.0.0`.

---

## Overview

The backend runs on **Cloudflare Pages Functions** (Workers runtime with `nodejs_compat`).
All core business APIs have converged onto a single **Hono** application (`functions/lib/hono/app.js`), mounted through `functions/api/[[route]].js`. Only a small, explicit set of non-Hono Pages file-based routes remains for binary file delivery, public share endpoints, Turnstile verification, health ping, cron jobs, and SPA rewrites.

Production code under `functions/` **must remain pure ESM `.js`**.

---

## Directory Layout

```text
functions/
├── _middleware.js                  # Edge middleware: Sentry Pages plugin + non-/api /admin* page JWT gate
├── _shared/                        # Internal backend shared utilities & barrel exports
├── api/
│   ├── [[route]].js                # Catch-all adapter forwarding /api/* to Hono app.fetch(req, env, ctx)
│   ├── ping.js                     # Preserved file route: lightweight ping
│   ├── cron/                       # Preserved file routes (Bearer CRON_SECRET): outbox, reconcile, reminders, backup
│   ├── gallery/[token].js          # Preserved file route: public gallery share
│   ├── space/[token].js            # Preserved file route: public space share
│   ├── turnstile/verify.js         # Preserved file route: Turnstile verification
│   └── utils/                      # Low-level helpers (auth, id, sql, constants, sanitize, response.js, backup-utils)
├── file/[id].js                    # Preserved file route: authenticated R2 / external proxy file delivery
├── gallery/[[path]].js             # SPA rewrite for /gallery/*
├── space/[[path]].js               # SPA rewrite for /space/*
├── sales/[[path]].js               # SPA rewrite for /sales/*
├── lib/
│   ├── hono/
│   │   ├── app.js                  # Root Hono app, global middleware chain, route mounting, onError/notFound
│   │   ├── errors.js               # AppError hierarchy (BadRequest, Unauthorized, Forbidden, NotFound, Conflict)
│   │   ├── middleware/             # auth, sales-auth, rateLimit, ai-rate-limit, cache, traceId, errorHandler
│   │   ├── _shared/                # audit-helpers, audit-route-contract, audit-route-exclusions, url-security, auth-helpers, domain-outbox
│   │   ├── schemas/                # Zod validation schemas per domain
│   │   ├── utils/                  # Hono utilities (e.g. zod-to-openapi.js)
│   │   └── routes/
│   │       ├── manage/             # Admin APIs (~36 modules + orders/, products/, purchase-orders/, spaces/)
│   │       ├── sales/              # Salesperson APIs (auth, files, notifications, orders, products, profile, spaces)
│   │       └── v1/                 # Auth, health, permissions, users, api-docs, and thin compat proxies
│   ├── authz/                      # OPA WASM runtime + generated/policy-artifact.{js,wasm}
│   ├── db/                         # D1 helpers (batch.js, errors.js)
│   ├── cache/                      # Cache abstraction helpers
│   ├── async/                      # Async helpers
│   └── utils/                      # Low-level lib utilities
├── services/                       # Domain orchestration, inventory ledger, procurement, ERP, outbox, projections
│   ├── _shared/                    # Shared service primitives (e.g. inventory-write-statements.js)
│   ├── consumers/                  # Durable outbox consumers (audit, cache, notification, webhook, read-model-refresher, ...)
│   ├── OrderLineFulfillmentService/# Modular line-level fulfillment service
│   └── product-catalog/            # Product catalog orchestration helpers
├── ai/                             # AI orchestration, stream engine, action sessions, config manager, data-masker, log-safe-serializer
├── repositories/                   # D1 parameterized SQL access layer (+ order/ split modules)
├── storage/                        # Multi-storage providers (R2 default, optional Telegram/S3)
├── utils/                          # AI helper utilities (do NOT confuse with legacy middleware paths)
└── types/                          # .ts declarations checked via tsconfig.backend.json (NOT executed at runtime; entities.ts synced to 0107)

shared/utils/                       # Runtime-agnostic pure ESM logic shared across frontend and backend (purified, zero reverse imports)
migrations/                         # Single source of truth for D1 SQL schema (109 files, 0001_..0107_; new migrations start at 0108_)
policy/                             # OPA Rego authorization source (authz.rego, metadata.json, tests/)
pnpm-workspace.yaml                 # Version-controlled single-repo pnpm v12 config (allowBuilds & overrides; do NOT add unreviewed packages:)
```

---

## Routing & Layering Boundaries

### Hono Primary Routes vs. Preserved File-Based Routes

- **All new business APIs MUST live under `functions/lib/hono/routes/{manage,sales,v1}/`** and be mounted in `functions/lib/hono/app.js`.
- Global Hono middleware order (`functions/lib/hono/app.js`):
  1. `logger()`
  2. `traceIdMiddleware`
  3. `cors(...)`
  4. `secureHeaders()`
  5. `/api/*` → `rateLimitMiddleware`
  6. `/api/{v1,manage,sales}/*` → `authMiddleware`
  7. Route-level `requirePermission('<action>')` (OPA WASM) or `salesAuthMiddleware`
- **Preserved file-based routes** (`functions/file/[id].js`, `functions/api/{gallery,space,turnstile,ping,cron}/*`) sit **outside** the Hono middleware chain and MUST enforce their own authentication, rate limiting, response-header hardening, and input sanitization.

### Dependency Direction

```text
routes/ (Zod validation, authz, idempotency, audit declarations)
   ↓
services/ & ai/ (business rules, inventory ledger, outbox publishing, orchestration)
   ↓
repositories/ (D1 parameterized SQL, ALLOWED_UPDATE_COLUMNS, batch assertions)
   ↓
lib/ & api/utils/ (db, authz, cache, hono primitives)
```

- **Never invert dependencies**: repositories must NOT import service-layer DB helpers (keep query prefetchers inside `functions/repositories/`).
- **Keep `shared/utils/` pure**: `shared/utils/` has been purified with zero reverse imports into `functions/` or `src/` (enforced by `functions/api/utils/__tests__/shared-utils-purity.audit.test.js`); never reintroduce reverse dependencies.

---

## Pure ESM `.js` Runtime Constraint

- `functions/` runtime code is **pure ESM `.js`** (`npx tsc --noEmit -p tsconfig.backend.json` checks `.ts` declaration files under `functions/` and does not typecheck `.js`).
- **Forbidden**: importing or re-exporting `.ts` files from `.js` runtime files.
- **Schema truth**: `scripts/init-database.sql` and `functions/types/entities.ts` are synchronized to `0107` and guarded by `scripts/__tests__/init-database-bootstrap-consistency.test.js`, yet `migrations/` remains the sole schema source of truth — always verify against `migrations/`.
- Whenever you modify exports or barrel files (such as `functions/_shared/utils.js`), verify pure Node ESM loading without strip-types:

```bash
node --no-experimental-strip-types --input-type=module -e "import('./functions/lib/hono/app.js')"
```

---

## Naming Conventions

- **Route modules**: `kebab-case.js` or domain subdirectories with `index.js` (e.g., `routes/manage/purchase-orders/index.js`, `routes/manage/orders/detail/`).
- **Services & Repositories**: `PascalCase.js` classes (e.g., `InventoryService.js`, `OrderRepository.js`) or modular directories (`OrderLineFulfillmentService/`, `repositories/order/`).
- **Shared utilities & schemas**: `kebab-case.js` (e.g., `url-security.js`, `audit-helpers.js`, `inventory-write-statements.js`).
- **Tests**: co-located under `__tests__/*.test.js`.
