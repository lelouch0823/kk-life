# Database Guidelines

> Cloudflare D1 (SQLite) query patterns, batch limits, concurrency guards, migration governance, and inventory/soft-delete contracts.

---

## Overview

Cloudflare D1 is the relational source of truth for orders, line fulfillment, products/variants, inventory balances/events, purchase orders, customers, files/CAS blobs, outbox jobs, and audit logs.
Every repository uses parameterized `db.prepare(...).bind(...)` statements, explicit column whitelists for dynamic updates, and SQL-level concurrency guards.

---

## Query Safety & Parameterization

- **Always parameterize**: use `db.prepare('... WHERE id = ?').bind(id)` — never interpolate user input into SQL strings.
- **Dynamic `UPDATE` column whitelist**: any repository supporting partial/dynamic updates MUST validate column names against an explicit `ALLOWED_UPDATE_COLUMNS` set before constructing `SET col = ?`.
- **SQL pushdown & hard `LIMIT`**: list endpoints, dashboards, and profit/stats aggregations must push filtering/aggregation to SQL or enforce an explicit `LIMIT`. Never load unbounded tables (e.g., all `order_lines`) into Worker memory.

---

## D1 Hard Limits & Batch Atomicity

### 1. Statement & Bind Parameter Limits

- **Max statements per `db.batch()`**: **100** (`D1_MAX_BATCH_SIZE = 100` in `functions/api/utils/constants.js`).
- **Max bound parameters per SQL statement**: **100**.
- When building `WHERE col IN (?, ?, ...)` alongside `N` fixed parameters (such as `updated_at` or `tenant/status` filters), each chunk MUST satisfy `chunkSize <= 100 - N` (**recommended: `<= 90`**) and execute as **separate queries per chunk**.

#### Wrong vs. Correct (`IN` Chunking)

```js
// Wrong: concatenating multiple chunked IN clauses into ONE SQL still exceeds 100 bind params,
// or passing 100 ids plus 1 fixed timestamp binds 101 params and crashes D1.
await db.prepare(`UPDATE t SET ts = ? WHERE id IN (${placeholders(100)})`).bind(ts, ...ids100).run();

// Correct: keep total bound params <= 90 per query and run each chunk independently.
for (const idChunk of chunkArray(ids, 90)) {
  await db
    .prepare(`UPDATE t SET updated_at = ? WHERE id IN (${inClause(idChunk.length)})`)
    .bind(ts, ...idChunk)
    .run();
}
```

### 2. `executeBatchChunks` Is NOT Atomic Across Chunks

`executeBatchChunks(db, statements, chunkSize)` in `functions/lib/db/batch.js` runs each chunk in its own independent `db.batch(chunk)` transaction:

- If chunk 2 fails, chunk 1 is **already committed**.
- **Never** split an aggregate mutation or a single inventory/ledger mutation (typically 4–5 statements) across chunk boundaries.
- For bulk loops (e.g., `InventoryService.applyBatch`), group statements by atomic unit so no single unit straddles a 100-statement boundary.

---

## Atomic Concurrency Guards (`changes() = 1` Assertion)

D1 does not support interactive multi-roundtrip transactions (`BEGIN ... COMMIT` across separate awaits).
Optimistic locks, status transitions, and capacity checks MUST be pushed into SQL `WHERE` clauses (or `INSERT ... SELECT ... WHERE ...`) and immediately followed inside the **same `db.batch()`** by `buildPreviousWriteAssertionStatement(db)` (`functions/repositories/order/mutation-helpers.js`):

```js
export function buildPreviousWriteAssertionStatement(db) {
  return db.prepare(
    "SELECT json_extract(CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json' END, '$') AS guard_ok"
  );
}
```

- When the guarded `UPDATE` or `INSERT ... SELECT` affects `0` rows (concurrent state change, archived order, stale version, or insufficient stock/capacity), `json_extract('not-json', '$')` throws `malformed json`, forcing SQLite/D1 to roll back the entire batch atomically.
- Map `isPreviousWriteAssertionError(error)` (`malformed json`) cleanly to a 409 `ConflictError` (or domain conflict error) instead of leaking a 500.

---

## Migrations & Schema Governance

- **Single source of truth**: `migrations/` (synchronized through `0132_` — always check the max numeric prefix via `ls migrations/ | tail` before adding a migration, since increments may have landed after docs were written; new migrations increment from the highest numeric prefix in `migrations/`).
  - **Forbidden**: adding `.sql` files under `scripts/migrations/` (enforced by both `init-database-bootstrap-consistency.test.js` and `pnpm qa:check-db-guardrails`).
  - **Bootstrap & type parity**: `scripts/init-database.sql` and `functions/types/entities.ts` (via `DatabaseTableRowMap` covering every base table) are kept synchronized with `migrations/` and enforced by `scripts/__tests__/init-database-bootstrap-consistency.test.js` using full normalized schema parity (columns, nullability, defaults, foreign keys, CHECK constraints, normalized index/view/trigger SQL, 78 atomic category seed rows, and 100% TS Row interface alignment); `migrations/` remains the sole authoritative schema source of truth.
- **Mandatory prefix & coding guardrail gates**: run `pnpm db:migrations:check-prefix` and `pnpm qa:check-db-guardrails` before committing any migration or DB layer change (historical duplicate prefixes are frozen in `scripts/migration-prefix-allowlist.json`). The guardrail enforces 9 static rules: expanded sensitive-table `SELECT *` (covering FROM/JOIN/comma joins), double-quoted `""`, trigger+ALTER separation (`> 0113`), unwrapped `MAX(cost_price/stock_quantity)`, soft-delete index breakers (`COALESCE(is_deleted)` / `is_deleted IS NULL OR is_deleted = 0`), silent `MAX(0, on_hand)` clamps, module-level cross-request Promise/inflight caches, raw `c.get('user')` in Outbox payloads, and `scripts/migrations/*.sql` prohibition.
- **Execution commands**:
  - Local: `pnpm db:migrate:local`
  - Remote (only with explicit user confirmation): `pnpm db:migrate:preview` / `pnpm db:migrate:prod` (uses `scripts/d1-safe-migrate.mjs`; `:raw` is emergency-only).
- **FORBIDDEN — Destructive parent-table rebuilds**:
  - **Never** run `DROP TABLE <parent>` to recreate a table referenced by foreign keys with `ON DELETE CASCADE`, `SET NULL`, or `RESTRICT`. D1 enforces `foreign_keys = ON` and ignores `PRAGMA foreign_keys = OFF` remotely; dropping a parent table cascades deletion across child rows (such as `order_lines`, `product_variants`, `order_timeline`).
  - Use additive `ALTER TABLE ... ADD COLUMN` migrations or non-destructive table evolution instead, and test migrations against a populated SQLite database with parent+child rows.
- **Triggers & FTS5**:
  - Separate `CREATE TRIGGER` migrations from non-idempotent DDL so safe-migrate retries cannot duplicate side effects.
  - Rebuild FTS5 virtual tables using `INSERT INTO <table_fts>(<table_fts>) VALUES('rebuild');` rather than blind `INSERT` loops.
  - D1 backup export MUST exclude FTS5 virtual tables and `*_fts*` `WITHOUT ROWID` shadow tables, and R2 multipart uploads (see `functions/api/utils/backup-utils.js`) MUST keep all non-final parts strictly equal-sized (`>= 5MiB`).

---

## Domain Ledger, Soft-Delete & CAS Invariants

1. **B1 Single Writer for Inventory (`inventory_balances.reserved`)**:
   - `inventory_balances.reserved` is maintained **exclusively** by `DemandService` following the order status machine (`ORDER_RESERVATION_ACTIVE_STATUSES`).
   - Line-level fulfillment (`OrderLineFulfillmentService`) writes only `order_lines`, `order_line_allocations`, and `on_hand`.
   - All inventory ledger mutations MUST flow through `functions/services/_shared/inventory-write-statements.js`.
   - **Forbidden**: silently clamping `on_hand` with `MAX(0, ...)` or overwriting existing variant stock during product edit/import.
2. **Product Read Model Ordering**:
   - Product active/archived status is derived from `product_projection.active_variant_count`.
   - After writes, **refresh `product_projection` first**, then emit product cache invalidation events.
3. **Default Soft-Delete & Archive Filters**:
   - All `files` and `folders` read queries MUST filter `is_deleted = 0` (including album/space joins and stats).
   - Standard order lists, searches, and aggregates MUST filter `archived_at IS NULL` unless the endpoint explicitly queries archived orders.
4. **R2 + D1 CAS Permanent Deletion**:
   - Permanent delete from trash MUST claim rows atomically via `DELETE FROM files WHERE id = ? AND is_deleted = 1` (using only rows actually deleted by the current request as the claim token) before calling `decrementRefCount` on `blobs` and deleting the R2 object when `ref_count` reaches `0`.
   - Never decrement `blobs.ref_count` for a pre-fetched file list without proving the current request deleted the `files` row while `is_deleted = 1`.
5. **Resource Lock Ordering**:
   - When acquiring multiple locks in `command_idempotency` (e.g., procurement resource locks), sort `resourceIds` deterministically before locking to prevent deadlocks.

---

## Free-Tier D1 Row-Read Budget & Snapshot Anti-Patterns (5M rows/day)

Cloudflare D1 Free Tier enforces an **account-wide 5,000,000 rows read/day** ceiling (`code: 7500`). Under this ceiling, row-read amplification—not request QPS—is the #1 outage vector. Every query and KV snapshot builder MUST follow the 5 rules below:

### 1. Never Trigger Heavy Snapshot Cold-Builds from High-Concurrency Sub-Resources

Because Workers (`compatibility_date >= 2024-10-14`) forbids sharing pending `Promise` objects across requests, `createVersionedKvCache` builds independently on a cold miss and writes back to KV via async `safeWaitUntil`. If a single page fires 20–50 concurrent `/file/:id` image requests right after a cache generation bump or KV TTL expiry, every request misses memory + KV simultaneously and triggers 20–50 parallel full-catalog rebuilds (burning 1M+ rows in one page load).

```js
// BAD: every concurrent /file/:id request can trigger a 30k+ row catalog rebuild
const snapshot = await new SalesCatalogSnapshotService().getSnapshot({ env, executionCtx });

// GOOD: high-concurrency sub-resources are strictly read-only cache consumers;
// on cold miss they fall back to O(log N) single-key index lookups (2–10 rows).
const snapshot = await new SalesCatalogSnapshotService().getSnapshot(
  { env, executionCtx },
  { allowBuild: false }
);
```

### 2. Never Trade a 3-Row Point Lookup for a 20,000-Row Snapshot Scan

Do NOT fold multi-table `UNION` scans over `product_variants` / `variant_images` into a catalog snapshot just to save a Tier-2 indexed point lookup (`idx_variant_images_image` / `idx_product_variants_status_image`).

- In `SalesCatalogSnapshotService._buildSnapshotFromDb`, `imageRefs` MUST only reuse `products.images` already fetched by the main query (**0 extra D1 reads**).
- For M:N junction tables like `product_categories`, prefer a single covering-index scan (`SELECT product_id, category_id FROM product_categories`) filtered in Worker memory against `validProductIdSet` over a 3-table `JOIN products JOIN product_projection` that multiplies rows read by ~4×.

### 3. Versioned KV Snapshots: Use Long TTLs & Never Cache Partial Errors

- Because versioned keys (`<prefix>${generation}`) rotate immediately on write invalidation via `CACHE_SCOPES`, keeping `kvTtlSeconds` at 600s only causes unnecessary natural-expiry rebuilds every 10 minutes. Use `kvTtlSeconds >= 3600` (1h+) for versioned read-only catalog snapshots.
- **Never** attach `.catch(() => ({ results: [] }))` to snapshot sub-queries unconditionally: if D1 returns `code: 7500` or times out, swallowing the error writes an incomplete snapshot (empty categories / empty links) into KV for the full TTL. Only fall back to `[]` on explicit `no such table` (minimal mock DBs); rethrow all other errors so `createVersionedKvCache` aborts cleanly without caching.

### 4. Lock SQLite Driving Tables with `CROSS JOIN` & `AS MATERIALIZED`

SQLite's query planner may reorder standard `JOIN` clauses and choose `product_projection` (`idx_product_projection_sales_rank`, 2,000+ rows) as the outer driving loop even when paired with `products_fts MATCH ?` or a tiny `WITH matched AS MATERIALIZED (...)` CTE—turning a 5-row lookup into a 4,000–8,500-row scan on every search.

```sql
-- BAD: SQLite scans all 2,000+ active product_projection rows first and probes FTS as a list subquery
SELECT p.id AS product_id
FROM products p
JOIN product_projection pp ON pp.product_id = p.id
WHERE p.rowid IN (SELECT rowid FROM products_fts WHERE products_fts MATCH ?)
  AND pp.active_variant_count > 0 AND pp.is_boutique_vm = 0
LIMIT 500;

-- GOOD: CROSS JOIN locks products_fts as the outer driving table (reads only matched rows)
SELECT p.id AS product_id
FROM products_fts
CROSS JOIN products p ON p.rowid = products_fts.rowid
CROSS JOIN product_projection pp ON pp.product_id = p.id
WHERE products_fts MATCH ?
  AND pp.active_variant_count > 0 AND pp.is_boutique_vm = 0
LIMIT 500;
```

- **Variant-list aggregate point lookups (`json_each` + `CROSS JOIN`)**: when aggregating per-variant metrics from wide fact tables such as `inventory_events` or `purchase_order_items` for a small set of `variantIds`, a plain `WHERE variant_id IN (SELECT value FROM json_each(?))` may still make SQLite choose a low-selectivity status index (`idx_inventory_events_event_type_occurred_at` or `idx_purchase_orders_status`) and scan all company shipments in 60 days or all open POs. Drive from a materialized `json_each` CTE with `CROSS JOIN` so SQLite probes by `variant_id` and joins parent tables by primary key (`orders`/`purchase_orders` `id=?`):

```sql
WITH tv AS MATERIALIZED (SELECT value AS vid FROM json_each(?))
SELECT tv.vid AS vid,
       COALESCE(SUM(CASE WHEN ie.occurred_at >= ? THEN ABS(ie.quantity_delta) ELSE 0 END), 0) AS sold30,
       COALESCE(SUM(ABS(ie.quantity_delta)), 0) AS sold60
FROM tv
CROSS JOIN inventory_events ie ON ie.variant_id = tv.vid
WHERE ie.event_type = 'order_shipment' AND ie.quantity_delta < 0 AND ie.occurred_at >= ?
GROUP BY tv.vid;
-- Plan verified via EXPLAIN QUERY PLAN: outer loop SCAN tv, inner SEARCH ie USING INDEX idx_inventory_events_variant_occurred_at (variant_id=? AND occurred_at>?)
```

- **Pure ESM modules under `shared/` run under WinterCG ESLint rules**: browser/Node globals such as bare `URL` constructor are not declared in `shared/` ESLint globals (`no-undef` fails CI). Write pure string-based URL/JSON helpers (or inject runtime-only dependencies at the `functions/` layer) and never import `functions/` or `node:*` modules into `shared/utils/`.

### 5. Use B-Tree Range Prefixes for Normalized Codes & Gate `%LIKE%` Fallbacks

- In SQLite's default case-insensitive `LIKE` mode, `col LIKE 'ABC%'` does **not** use a standard `BINARY` index (such as `idx_vuc_system_code_norm_active` or `idx_vuc_supplier_code_norm`). For uppercase-normalized code columns (`system_code_norm`, `supplier_code_norm`), use `col >= ? AND col < ?` via `buildAsciiPrefixUpperBound(normToken)` to guarantee an O(log N) B-Tree range scan (~2 rows on miss).
- On `product_variants`, suppress index selection on low-cardinality `status` with `+status = 'active'` when ranging on `sku` / `variant_code` / `supplier_sku`.
- Never run leading-wildcard `%LIKE%` scans on `variant_upstream_codes` or `product_variants` for pure alphabetic/pinyin queries (e.g. `baici`, `tp`); restrict `%LIKE%` fallbacks to code-like tokens containing digits (`/\d/`) when the prefix range scan returns insufficient hits.
- **Verification Gate**: Before merging any new search, snapshot, or high-frequency SQL, run `EXPLAIN QUERY PLAN` against `scripts/init-database.sql` in `node:sqlite` and verify the outer loop is NOT scanning `products`, `product_projection`, `product_variants`, or `variant_upstream_codes`.
