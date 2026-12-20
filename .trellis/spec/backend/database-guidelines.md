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

- **Single source of truth**: `migrations/` (synchronized through `0130_`; new migrations increment from the highest numeric prefix in `migrations/`).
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
