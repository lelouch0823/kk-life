# Quality Guidelines

> Executable backend quality and cross-layer security contracts for `functions/`.

---

## Overview

This document captures concrete, regression-tested backend engineering contracts discovered across audits and production fixes. For directory boundaries, D1 rules, error semantics, and logging/audit contracts, see the sibling guides in [backend/index.md](./index.md).

### Mandatory Verification Gates

- `pnpm lint`
- `pnpm test:unit:run`
- `pnpm db:migrations:check-prefix` (when touching `migrations/`)
- `pnpm qa:check-audit-route-coverage` and `CI=1 pnpm test:audit` (when touching write routes, auth, or audit)
- `node --no-experimental-strip-types --input-type=module -e "import('./functions/lib/hono/app.js')"` (when changing `functions/` exports or barrels)

### Active Scenario Contracts

1. Cross-Layer Security And Partial Update Fixes (share password PBKDF2, webhook partial update, streaming backup)
2. Product Delete Archives Active Variants
3. Batch Product Import Refreshes Product Projection
4. Product Projection Drives Product Status And Cache
5. Backend External Boundary And Archived Data Hardening
6. Runtime JS Module Loading And Public Share JSON Validation
7. Member Self-Mutation Lock And Atomic Last-Admin Guard
8. Owner Hierarchy, Buyer Role, And Scoped Custom Direct Permissions
9. Preorder Dual-Stage Triage And Visual Fail-Closed Contract
10. Overseas Buyer Procurement Advice Card And Provenance Contract
11. Independent Repo Tooling And HITL Sandboxed TDD Contract

---

## Scenario: Cross-Layer Security And Partial Update Fixes

### 1. Scope / Trigger

- Trigger: Backend changes that alter storage format, public API verification, partial update behavior, or infrastructure streaming behavior.
- Applies to: public share passwords, webhook configuration updates, and backup export/upload paths.
- Reason: These bugs happen at layer boundaries: write path changes without read-path support, partial schemas wired to full-overwrite repositories, and "streaming" code that still buffers internally.

### 2. Signatures

- Share password storage helper: `encodeSharePasswordForStorage(password, pepper) -> Promise<string|null>`.
- Share password verification helper: `verifySharePassword(password, storedPassword, pepper) -> Promise<boolean>`.
- Pepper source: `env.PASSWORD_PEPPER || env.JWT_SECRET`.
- Webhook update repository: `WebhookRepository.update(id, partialOrFullUpdate) -> Promise<Webhook|null>`.
- Backup export: `performStreamingBackup(env) -> Promise<{ filename, key, tables, originalSize, compressedSize }>`.

### 3. Contracts

- Public share passwords stored through management routes must be PBKDF2 records when a pepper exists.
- Public share passwords must still verify historical plaintext records.
- Public share password verification must support PBKDF2 and legacy `sha256(password + pepper)` records.
- Webhook update bodies are partial. Omitted fields must preserve existing persisted values, including hidden `secret`.
- To clear a webhook secret, callers must send a present empty/falsey `secret`; omission means preserve.
- Backup export must upload a `ReadableStream` through `CompressionStream` to R2 instead of materializing the full compressed payload as `ArrayBuffer`.

### 4. Validation & Error Matrix

- Missing share password input -> existing public share routes return password-required validation errors.
- Wrong share password -> public share routes record a password failure and return password error.
- PBKDF2 stored password without configured pepper -> verification fails; do not compare hash-looking records as plaintext.
- Webhook partial update with omitted `url/events/secret/headers` -> preserve existing values.
- Webhook partial update with invalid events -> `BadRequestError`.
- Backup table name from sqlite schema -> quote as SQL identifier before row export.

### 5. Good/Base/Bad Cases

- Good: management route hashes a share password, public route unlocks with the original password, and plaintext legacy shares still unlock.
- Base: share password is null/empty and remains null.
- Bad: write path stores `pbkdf2$sha256$...` while public route uses direct string comparison.
- Good: `{ "enabled": false }` updates only webhook enabled state and preserves URL/events/secret/headers.
- Bad: partial webhook body is validated but route passes `url: undefined`, `events: []`, or `secret: null` to a full-overwrite repository.
- Good: backup serializes rows page-by-page and uploads a compressed stream.
- Bad: backup accumulates all rows, all serialized table strings, or the full compressed buffer before upload.

### 6. Tests Required

- Unit test share password helpers for PBKDF2, legacy sha256, plaintext compatibility, and hash-as-password rejection.
- Public gallery/space route tests must unlock PBKDF2-stored passwords and plaintext legacy passwords.
- Manage folder/space route tests must assert stored share passwords are PBKDF2 records when pepper is configured.
- Webhook route and repository tests must cover partial update preservation, including hidden `secret`.
- Backup utility tests must assert R2 receives a `ReadableStream` and `Blob.arrayBuffer()` is not used.

### 7. Wrong vs Correct

#### Wrong

```js
// Partial schema says fields are optional, but this clears omitted values.
await repo.update(id, {
  url: body.url,
  events: body.events || [],
  secret: body.secret || null,
});

// Write path hashed the password, read path still compares plaintext.
if (!timingSafeCompare(password, folder.password)) return unauthorized();
```

#### Correct

```js
const existing = await repo.getByIdWithSecret(id);
await repo.update(id, {
  url: body.url ?? existing.url,
  events: body.events ?? existing.events,
  secret: body.secret !== undefined ? body.secret || null : existing.secret,
});

const stored = await encodeSharePasswordForStorage(password, pepper);
const ok = await verifySharePassword(password, stored, pepper);
```

---

## Scenario: Product Delete Archives Active Variants

### 1. Scope / Trigger

- Trigger: Backend, frontend, or QA automation work that touches management product deletion.
- Applies to: `DELETE /api/manage/products/:id`, product list verification, purchase-order/product-picker active variant queries, and E2E smoke assertions.
- Reason: The management delete endpoint is a soft-delete/archive contract. Treating it as hard deletion creates false-negative tests and misleading cleanup assumptions.

### 2. Signatures

- Management API: `DELETE /api/manage/products/:id -> { success: true, message: "Product variants archived" }`.
- Active variant verification API: `GET /api/manage/products/variants?search=<spu-or-keyword>`.
- Product list API: `GET /api/manage/products?search=<spu-or-name>`.
- Storage effect: `UPDATE product_variants SET status = 'archived', updated_at = ? WHERE product_id = ?`.

### 3. Contracts

- `DELETE /api/manage/products/:id` must require `products:manage`.
- The product row in `products` remains queryable after delete; do not assert that product search returns no product.
- All variants for the product must become `archived`.
- The product projection must refresh after archiving so active stock/availability reflects zero active variants.
- Product cache invalidation must publish a `product_archived` event for the affected product id.
- Frontend resource deletion may optimistically remove the row, but a subsequent product search can still return the product entity.

### 4. Validation & Error Matrix

- Product id not found -> `NotFoundError("Product not found")`.
- Existing variants and archive update affects zero rows -> `BadRequestError("Delete failed")`.
- Successful archive with variants -> response success and variant audit events for each archived variant.
- Successful archive with no variants -> response success if the product exists.
- Idempotent replay/resume -> return the stored public archive response and replay required side effects.

### 5. Good/Base/Bad Cases

- Good: UI clicks delete, confirms, receives `success: true`, then `/api/manage/products/variants?search=<spu>` returns no active variants for that product.
- Base: product list search still returns the product with zero active stock/availability after projection refresh.
- Bad: E2E tests fail because `/api/manage/products?search=<spu>` still returns the product entity.
- Bad: cleanup assumes product DELETE removes rows from `products`; repeated cleanup only archives variants again.

### 6. Tests Required

- Route tests must assert the public response message and that variants are archived.
- Route tests must cover missing product and zero-row archive failure when variants exist.
- Idempotency tests must cover replay/resume without duplicate cache or audit side effects.
- Frontend/E2E smoke tests must validate active variant absence through `/api/manage/products/variants`, not product entity absence.
- Projection/cache tests must assert active stock/availability is refreshed after archive.

### 7. Wrong vs Correct

#### Wrong

```js
await deleteProduct(product.id);
const stillFound = await findProductBySearch(product.spu);
if (stillFound) throw new Error('Product delete failed');
```

#### Correct

```js
const response = await deleteProduct(product.id);
if (!response.success) throw new Error('Product archive failed');

const activeVariant = await findActiveVariantBySearch(product.spu);
if (activeVariant) throw new Error('Product still has active variants');
```

---

## Scenario: Batch Product Import Refreshes Product Projection

### 1. Scope / Trigger

- Trigger: Backend changes that touch `POST /api/manage/products/batch`, product import replace/safe-merge behavior, product list/detail projections, or frontend QA flows that verify imported price/stock.
- Applies to: `ProductCatalogService.batchImportProducts`, product import UI, product list/detail after CSV import, and purchase-order picker setup data.
- Reason: Batch import writes `products` and `product_variants`, while management list/detail surfaces may read from `product_projection`. Without a refresh, a successful replace import can return stale price/stock in the UI.

### 2. Signatures

- Service: `ProductCatalogService.batchImportProducts(c, body, { skipCacheInvalidation? }) -> Promise<BatchImportResult>`.
- Result field: `BatchImportResult.productIds: string[]` lists product ids touched by successful or planned import operations.
- Refresh service: `ProductProjectionRefreshService.refreshByProductIds(productIds, c.executionCtx)`.
- API: `POST /api/manage/products/batch` accepts `{ items, import_mode }`.

### 3. Contracts

- On successful batch import with one or more `productIds`, refresh `product_projection` for those product ids before returning control to the route.
- The refresh must run before cache invalidation is scheduled, so downstream list/detail cache keys do not preserve stale projection data.
- Empty or failed imports must not refresh projections.
- Import response shape must continue to include summary, errors, conflicts, and `productIds`.

### 4. Validation & Error Matrix

- `items` missing or empty -> `BadRequestError("Invalid items array")`.
- `items.length > 500` -> `BadRequestError("Batch size limit exceeded (max 500)")`.
- Import validates but all rows fail -> `success: false`, no projection refresh.
- Import creates or updates products -> `success: true`, projection refresh for each touched product id.

### 5. Good/Base/Bad Cases

- Good: Replace-import SKU price from `88` to `99`; product detail/list show `99` after the import modal closes.
- Base: Safe-merge import that preserves conflicted fields refreshes projection for successfully processed products.
- Bad: Import response succeeds but UI still shows stale price/stock because only product/variant tables were updated.
- Bad: Cache invalidation is published before projection refresh and clients receive stale cached list/detail responses.

### 6. Tests Required

- Service boundary test must assert `refreshByProductIds(result.productIds, c.executionCtx)` after a successful batch import.
- Route/product import tests should keep asserting response summary and product ids.
- QA flow should import through the UI, search the imported SPU, open product detail, and assert updated brand, price, and stock.

### 7. Wrong vs Correct

#### Wrong

```js
const result = await executeProductCatalogBatchImport(...);
await scheduleProductCacheInvalidation(c, { productIds: result.productIds });
return result;
```

#### Correct

```js
const result = await executeProductCatalogBatchImport(...);
if (result.success && result.productIds?.length) {
  await new ProductProjectionRefreshService(db).refreshByProductIds(result.productIds, c.executionCtx);
}
await scheduleProductCacheInvalidation(c, { productIds: result.productIds });
return result;
```

---

## Scenario: Product Projection Drives Product Status And Cache

### 1. Scope / Trigger

- Trigger: Backend changes that touch product status, variant status, inventory/demand writes, purchase receipt/reversal flows, product cache events, or sales product availability.
- Applies to: `ProductRepository`, `ProductProjectionRepository`, `ProductProjectionRefreshService`, product manage routes, batch variant status routes, `InventoryService`, `DemandService`, and procurement receipt/reversal services.
- Reason: Product list/detail/sales surfaces read projection-backed values. Updating only `products.status` or publishing variant ids as product cache ids leaves stale product status, stock, and sales visibility.

### 2. Signatures

- Read contract: product status in product list/detail is derived from `product_projection.active_variant_count`.
- Refresh by product: `ProductProjectionRefreshService.refreshByProductIds(productIds, executionCtx?)`.
- Refresh by variant: `ProductProjectionRefreshService.refreshByVariantIds(variantIds, executionCtx?)`.
- Single refresh: `ProductProjectionRepository.refreshByProductId(productId)`.
- Product cache event helper: `publishProductCacheEvent(c, eventType, productIds)`.
- Batch variant status API: `POST /api/manage/products/batch/status` with `{ variantIds: string[], status: "active" | "archived" }`.

### 3. Contracts

- Product list/detail status must be computed from active variants:
  `COALESCE(product_projection.active_variant_count, 0) > 0 -> "active"`, otherwise `"archived"`.
- Do not use `products.status` as the source of truth for product list filters, sales visibility, price, stock, or availability.
- Product status changes must update `product_variants.status`, touch `products.updated_at`, refresh product projection, and publish a product cache event.
- Batch variant status changes must resolve affected `variantIds` to product ids before publishing cache events.
- Product cache payloads use product ids: `product_id` for one product and `product_ids` for many products. Do not publish variant ids in these fields.
- Inventory, demand, purchase receipt, and receipt reversal flows that change variant stock/availability/demand must refresh product projection for affected variants.
- Metadata/media-only product writes may not change projection values, but must still publish product cache events.

### 4. Validation & Error Matrix

- Unknown product id on status update -> existing product route error contract.
- Invalid status outside `"active" | "archived"` -> validation error before writes.
- Batch variant status with unknown variant ids -> no product cache ids for missing variants; refresh only resolvable ids.
- Projection refresh receives empty ids -> no-op.
- Product cache event receives only variant ids -> test failure; cache consumer cannot invalidate product/space/sales read models consistently.

### 5. Good/Base/Bad Cases

- Good: archiving the last active variant refreshes `product_projection`, product list returns `status: "archived"`, and sales catalog hides it.
- Base: archiving one of several active variants keeps product list `status: "active"` and recalculates min price/stock from remaining active variants.
- Good: receipt reversal lowers available stock, refreshes product projection by variant id, and product detail reflects the rollback.
- Bad: `UPDATE products SET status = "archived"` runs while variants remain active; product list and sales catalog disagree.
- Bad: batch status publishes `product_ids: variantIds`; cache invalidation misses product detail and space/sales product payloads.

### 6. Tests Required

- Repository tests must assert product status filters and list rows derive status from `product_projection.active_variant_count`.
- Product status route tests must assert projection refresh and product cache event publication after status changes.
- Batch status route tests must assert variant ids are resolved to product ids before cache publication.
- Inventory, demand, receipt, and reversal service tests must assert affected product projections are refreshed by variant id.
- Real API or integration tests should cover sales product visibility after stock/status/receipt transitions when the change touches a user-facing path.

### 7. Wrong vs Correct

#### Wrong

```js
await db.prepare('UPDATE products SET status = ? WHERE id = ?').bind(status, productId).run();
await publishProductCacheEvent(c, 'product_batch_archived', variantIds);
```

#### Correct

```js
await db
  .prepare('UPDATE product_variants SET status = ?, updated_at = ? WHERE product_id = ?')
  .bind(nextVariantStatus, now, productId)
  .run();
await new ProductProjectionRefreshService(db).refreshByProductIds([productId], c.executionCtx);
await publishProductCacheEvent(c, 'product_updated', [productId]);
```

---

## Scenario: Backend External Boundary And Archived Data Hardening

### 1. Scope / Trigger

- Trigger: Backend changes that touch uploads, external callback URLs, public verification endpoints, read DTOs containing secrets, or archived order read/write paths.
- Applies to: `functions/api/utils/file-utils.js`, Hono manage upload/webhook/settings/ERP routes, Turnstile verification, salesperson responses, order repositories, sales routes, and reporting/stat repositories.
- Reason: These surfaces cross trust boundaries. Client-provided identifiers, remote URLs, missing external-call timeouts, sensitive token fields, and soft-deleted business records must be handled consistently across routes, services, and repositories.

### 2. Signatures

- Upload helper: `uploadFile(env, file, metadata, options?) -> Promise<FileRecordLike>`.
- Caller metadata field: `contentHash?: string`.
- URL validation helper: `validateExternalUrl(url, env, options?) -> { valid: boolean, reason?: string }`.
- Safe fetch options helper: `buildSafeExternalFetchOptions(init?, timeoutMs?) -> RequestInit`.
- Turnstile endpoint: `POST /api/turnstile/verify` with JSON `{ token: string }`.
- ERP webhook endpoint: `POST /api/manage/erp-sync/connections/:id/webhook`.
- Salesperson read APIs: list/detail responses must omit `accessToken`; token reset responses may return the new token.

### 3. Contracts

- `contentHash` from the client is advisory only. When present, validate it as SHA-256 hex, compute the server-side SHA-256 for supported uploads, reject mismatches, and use the computed hash as the storage/CAS key.
- External service calls must validate URLs with environment-aware private-address rules, use `redirect: "manual"`, and attach an abort timeout signal.
- Production Turnstile verification fails closed when `TURNSTILE_SECRET_KEY` is absent; malformed JSON returns a stable `400`.
- ERP webhook HMAC accepts the legacy bare hex form and the canonical `sha256=<base64>` form. Missing or invalid signatures return `401`, disabled/missing connections return `404`, and missing connection secrets return `500`.
- Ordinary order reads, sales views, exports, reporting, receivables, payment stats, and profit stats exclude archived orders by default.
- Ordinary admin writes to archived orders are blocked. Recovery/admin-only archive workflows must use explicit archive-aware paths.
- Order mutations that guard `orders.archived_at IS NULL` and then write sidecars must place a `changes() = 1` assertion immediately after the guarded `UPDATE orders` in the same D1 batch.
- Procurement receipt commands must include resource-lock release statements in the final D1 batch-size guard before executing the atomic write batch.
- Read DTOs for salesperson list/detail must strip `accessToken`; only explicit token reset/creation flows may return a token value.

### 4. Validation & Error Matrix

- Upload `contentHash` missing -> compute server hash when supported and continue.
- Upload `contentHash` malformed -> `BadRequestError` before storage write.
- Upload `contentHash` valid but mismatched -> `BadRequestError("contentHash does not match file content")`.
- External URL resolves to loopback/private/link-local or IPv4-mapped private IPv6 in production -> validation failure.
- External URL redirects -> do not auto-follow; surface the manual redirect response or configured route error.
- Turnstile JSON parse failure -> `400`.
- Turnstile secret missing in production -> verification failure, not bypass.
- Archived order update through ordinary route/service -> `BadRequestError` or `NotFoundError` according to the route contract.
- Guarded order `UPDATE orders ... archived_at IS NULL` changes zero rows -> abort before order payload, line, file, timeline, or other sidecar writes.
- Receipt final write plan plus lock-release statements exceeds D1 batch size -> `BadRequestError("本次收货包含的写入过多，请拆分后重试")` and cleanup the reserved command before receipt side effects.
- Salesperson list/detail response includes `accessToken` -> test failure.

### 5. Good/Base/Bad Cases

- Good: upload receives a correct SHA-256 from the client, recomputes the same hash, stores by the computed value, and deduplicates by content.
- Base: small upload omits `contentHash`; backend computes a hash and stores by content.
- Bad: upload trusts caller `contentHash` and lets a caller choose another object's storage key.
- Good: webhook retry/test uses validated URL plus `buildSafeExternalFetchOptions({ method, headers, body })`.
- Bad: webhook/ERP/settings code calls `fetch(userUrl)` directly or follows redirects automatically.
- Good: order statistics repositories add `archived_at IS NULL` to ordinary reporting queries.
- Bad: a route hides archived orders but a lower-level repository mutation can still update archived rows.
- Good: salesperson list/detail can be used by `users:read` without exposing login tokens.
- Bad: a hidden secret is stripped in one route but leaked by a shared transformer or detail route.

### 6. Tests Required

- Upload tests must cover malformed hash, mismatched hash, computed hash storage, and dedupe behavior.
- URL security tests must cover loopback/private hosts, IPv4-mapped IPv6, manual redirect behavior, and allowed local development cases.
- Route/service tests that call external URLs must assert `redirect: "manual"` and an abort signal are passed to fetch.
- Turnstile tests must cover malformed JSON, production missing-secret fail-closed behavior, and timeout handling.
- ERP webhook route and service tests must cover public auth bypass only for the exact webhook path plus both signature formats.
- Archived-order tests must cover ordinary list/report/stat exclusions and blocked write paths at both route and repository/service levels.
- Order mutation tests must simulate a zero-row guarded order update and assert no sidecar statements execute after the failed guard.
- Receipt command tests must cover the boundary where receipt writes fit under D1's batch limit until resource-lock release deletes are counted.
- Salesperson route tests must assert list/detail omit `accessToken` and reset-token still returns the newly generated token.

### 7. Wrong vs Correct

#### Wrong

```js
// Caller controls the storage identity.
const hash = metadata.contentHash;
await env.R2.put(hash, file.stream());

// Untrusted URL follows redirects and has no timeout.
await fetch(webhook.url, { method: 'POST', body });

// Sidecars can still run when the active-order guard changes zero rows.
await db.batch([updateOrderStmt, payloadUpsertStmt, lineUpdateStmt]);

// Lock release deletes are omitted from the atomic batch-size guard.
if (countReceiptWriteStatements(preparedReceipts) > 100) throw tooManyWrites;

// Secret-bearing repository row is returned as the public DTO.
return c.json(await salespersonRepo.getById(id));
```

#### Correct

```js
const computedHash = await computeSha256(file);
if (metadata.contentHash && metadata.contentHash !== computedHash) {
  throw new BadRequestError('contentHash does not match file content');
}
await env.R2.put(computedHash, file.stream());

const safeUrl = validateExternalUrl(webhook.url, env);
if (!safeUrl.valid) throw new BadRequestError(safeUrl.reason);
await fetch(webhook.url, buildSafeExternalFetchOptions({ method: 'POST', body }));

await db.batch([
  updateOrderStmt,
  db.prepare("SELECT json_extract(CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json' END, '$')"),
  payloadUpsertStmt,
  lineUpdateStmt,
]);

const lockReleaseCount = new Set(preparedReceipts.map((receipt) => receipt.purchaseOrderItemId))
  .size;
if (countReceiptWriteStatements(preparedReceipts, { lockReleaseCount }) > 100) {
  throw new BadRequestError('本次收货包含的写入过多，请拆分后重试');
}

const salesperson = await salespersonRepo.getById(id);
delete salesperson.accessToken;
return c.json(salesperson);
```

---

## Scenario: Runtime JS Module Loading And Public Share JSON Validation

### 1. Scope / Trigger

- Trigger: Backend changes that add `.js` runtime entrypoints, repository wrappers, public share password POST routes, or imports shared with TypeScript/frontend code.
- Applies to: `functions/lib/hono/app.js`, cron entrypoints, runtime route/service modules, public gallery/space password verification routes, and repository modules imported by runtime `.js`.
- Reason: Cloudflare/Node runtime module loading must not depend on Node 24 TypeScript stripping, and public share validation must return stable body validation errors before lockout state changes response ordering.

### 2. Signatures

- Module smoke: `node --no-experimental-strip-types --input-type=module -e "import('./functions/lib/hono/app.js')"`.
- Module smoke: `node --no-experimental-strip-types --input-type=module -e "import('./functions/api/cron/outbox.js')"`.
- Public gallery password API: `POST /api/gallery/:token` with JSON `{ "password": string }`.
- Public space password API: `POST /api/space/:token` with JSON `{ "password": string }`.

### 3. Contracts

- Runtime `.js` modules must import other runtime modules with `.js` specifiers.
- Repository modules imported by runtime `.js` must be real JavaScript modules; `.js` wrappers must not re-export `.ts` files.
- Backend runtime modules must not import frontend `.ts` utilities through a `.js` wrapper that re-exports TypeScript.
- Public share POST routes must parse JSON and validate required `password` before calling `authorizePublicPasswordAttempt`.
- Malformed JSON returns `400` even when the share/IP lockout key is already locked.
- Lockout checks and failure recording run only after a syntactically valid JSON body with a non-empty password.

### 4. Validation & Error Matrix

- Runtime import resolves a `.ts` file with TypeScript stripping disabled -> smoke test failure.
- Runtime repository wrapper re-exports `./Repository.ts` -> smoke test failure.
- Malformed public share JSON -> `400`.
- Empty/missing public share password -> `400`.
- Valid JSON plus locked public share key -> `429`.
- Valid JSON plus wrong public share password -> record failure and return `401`.

### 5. Good/Base/Bad Cases

- Good: `functions/repositories/ProductRepository.js` contains executable JS and runtime routes import `ProductRepository.js`.
- Base: repository unit tests may still import `.ts` sources when they intentionally test source behavior.
- Bad: `functions/repositories/ProductRepository.js` contains `export * from './ProductRepository.ts'`.
- Good: gallery password POST parses malformed JSON and returns `400` without reading lockout KV.
- Bad: gallery password POST checks lockout first and returns `429` for malformed JSON when locked.

### 6. Tests Required

- Backend module-load smoke must run Node with `--no-experimental-strip-types` for the Hono app and cron entrypoints.
- Public gallery/space tests must cover malformed password JSON returning `400`.
- Public gallery lockout regression must assert malformed JSON returns `400` and does not call lockout KV.
- Route tests that mock repositories must mock the same `.js` module path imported by the runtime route.

### 7. Wrong vs Correct

#### Wrong

```js
// Runtime wrapper still requires TypeScript stripping.
export * from './NotificationRepository.ts';

const throttleError = await authorizePublicPasswordAttempt(env, request, key);
if (throttleError) return throttleError;
const body = await request.json();
```

#### Correct

```js
import { NotificationRepository } from '../../../../repositories/NotificationRepository.js';

let body;
try {
  body = await request.json();
} catch {
  return error(MSG.COMMON.INVALID_PARAMS, 400);
}

const throttleError = await authorizePublicPasswordAttempt(env, request, key);
if (throttleError) return throttleError;
```

---

## Scenario: Member Self-Mutation Lock And Atomic Last-Admin Guard

### 1. Scope / Trigger

- Trigger: Backend changes that touch member/user/salesperson updates, role assignment mutations, direct permission mutations, account deactivation, or account deletion.
- Applies to: `functions/services/MemberService.js`, `functions/lib/hono/routes/manage/members.js`, `functions/lib/hono/routes/v1/users.js`, `functions/lib/hono/routes/manage/salespersons.js`, and `functions/lib/db/assertions.js`.
- Reason: Allowing an authenticated actor (even a super admin) to demote or disable themselves causes accidental self-lockout and immediate session revocation, while check-then-act `SELECT COUNT` Last-Admin checks suffer from TOCTOU races when two admins mutate each other concurrently.

### 2. Signatures

- Atomic invariant builder: `buildActiveGlobalAdminInvariantStatement(db) -> D1PreparedStatement` (`functions/lib/db/assertions.js`).
- Unified member service: `MemberService.updateMember(id, input, { actor, scope })`, `MemberService.deleteMember(id, { actor, scope })`.
- Legacy compatibility routes: `PUT /api/v1/users/:id`, `DELETE /api/v1/users/:id`, `PUT|PATCH /api/manage/salespersons/:id`, `DELETE /api/manage/salespersons/:id`.

### 3. Contracts

- **No self-role / self-permission / self-active mutation**: When `actor.id === targetUserId`, mutations that alter role assignments (`assignments` / `role`), direct `permissions`, or `isActive` (or delete the linked account) must be rejected with `BadRequestError` (`400`) before writing to D1.
- **Idempotent no-op self-edit**: When `actor.id === targetUserId` and the caller only updates profile fields (`name`, `username`, `phone`, `email`, `password`)—or passes identical unchanged `assignments`/`permissions`/`isActive`—the update must succeed without rewriting `user_role_assignments` or unnecessarily revoking sessions for unchanged roles.
- **No Web break-glass admin backdoor**: Super admin handover must follow the two-person flow (promote/create successor admin -> verify login -> successor demotes/disables previous admin). Never relax self-demotion or Last-Admin guards under the assumption of a secondary Web backdoor.
- **Atomic Last Active Admin invariant**: Any write that removes an active global `admin` role, disables an active global `admin`, or deletes an active global `admin` (including via linked `salespersons` deactivation/deletion) must keep a fast-fail pre-check **and** append `buildActiveGlobalAdminInvariantStatement(db)` inside the same `db.batch([...])` after the write statements.
- When `buildActiveGlobalAdminInvariantStatement(db)` triggers `malformed JSON`, catch via `isPreviousWriteAssertionError(err)` and map to `ConflictError('系统至少需要保留一位启用中的超级管理员')` (`409`).
- When a batch also uses `buildPreviousWriteAssertionStatement(db)` for `404` existence checks (e.g., `DELETE /api/manage/salespersons/:id`), disambiguate `404` vs `409` on rollback by verifying whether the target row still exists.

### 4. Validation & Error Matrix

- Any update/delete removing or disabling the **sole** active global `admin` (including self-disable/self-demotion via `MemberService.updateMember` or `/api/manage/salespersons/:id`) -> `ConflictError` (`409`) first (preserving Last-Admin precedence and atomic batch rollback).
- Actor updates own `assignments` or `role` to a different set (when another active admin exists or actor keeps `admin`) -> `BadRequestError` (`400`).
- Actor updates own direct `permissions` to a different set -> `BadRequestError` (`400`).
- Actor sets own `isActive` to `false` (via `/api/manage/members/:id` or linked `/api/manage/salespersons/:id` when another active admin exists) -> `BadRequestError` (`400`).
- Actor deletes own account (via `/api/manage/members/:id`, `/api/v1/users/:id`, or linked `/api/manage/salespersons/:id` when another active admin exists) -> `BadRequestError` (`400`).
- Another admin attempts to demote, disable, or delete the last active global `admin` (sequentially or concurrently) -> `ConflictError` (`409`) and full D1 batch rollback.
- Actor updates only own `name` / `phone` / `email` -> `200`, roles and active sessions preserved.

### 5. Good/Base/Bad Cases

- Good: Admin A updates own display name via `PATCH /api/manage/members/:selfId`; request succeeds (`200`) and session stays active.
- Good: Admin A attempts to change own role from `admin` to `sales` even when Admin B exists -> rejected (`400`), Admin A remains `admin`.
- Good: Admin A and Admin B concurrently demote each other via `updateMember` -> at most one batch commits; the second batch fails `buildActiveGlobalAdminInvariantStatement(db)`, rolls back atomically, and returns `409`.
- Base: Admin A promotes Admin B, then Admin B demotes Admin A to `sales` -> succeeds (`200`) while Admin B remains active global `admin`.
- Bad: Checking `COUNT(*) >= 1` in a separate `SELECT` before `db.batch()` without an in-batch invariant assertion, allowing concurrent demotions to leave zero active admins.
- Bad: Guarding `/api/manage/members` while forgetting `PUT /api/v1/users/:id` or `PATCH /api/manage/salespersons/:id` (`isActive: false` syncing to `users.is_active = 0`).

### 6. Tests Required

- Real SQLite tests for `MemberService` / `/api/manage/members`: self-role change (`400`), self-permission change (`400`), self-disable (`400`), self-profile-only edit (`200` without session revocation), and atomic rollback when the last active admin disappears between pre-check and `db.batch()`.
- Real SQLite tests for `/api/v1/users/:id`: self-role/permission mutation blocked (`400`) even when a second admin exists, plus Last-Admin atomic rollback (`409`).
- Real SQLite tests for `/api/manage/salespersons/:id`: self-disable via `PATCH { isActive: false }` (`400`), self-delete (`400`), and disabling/deleting a linked last active admin blocked (`409`) with atomic batch guard.

### 7. Wrong vs Correct

#### Wrong

```js
// Allows self-demotion and suffers from TOCTOU race across concurrent admin updates.
if (wasActiveGlobalAdmin && !willBeActiveGlobalAdmin) {
  const otherAdmins = await this._countOtherActiveGlobalAdmins(id);
  if (otherAdmins < 1) throw new ConflictError('系统至少需要保留一位启用中的超级管理员');
}
await this.db.batch([updateUserStmt, deleteAssignmentsStmt, ...insertAssignmentStmts]);
```

#### Correct

```js
if (isSelf && assignmentsChanged) {
  throw new BadRequestError('不能修改当前登录账户的角色授权，如需变更请由其他超级管理员操作');
}
if (wasActiveGlobalAdmin && !willBeActiveGlobalAdmin) {
  const otherAdmins = await this._countOtherActiveGlobalAdmins(id);
  if (otherAdmins < 1) throw new ConflictError('系统至少需要保留一位启用中的超级管理员');
}
const statements = [updateUserStmt, deleteAssignmentsStmt, ...insertAssignmentStmts];
if (wasActiveGlobalAdmin && !willBeActiveGlobalAdmin) {
  statements.push(buildActiveGlobalAdminInvariantStatement(this.db));
}
try {
  await this.db.batch(statements);
} catch (err) {
  if (isPreviousWriteAssertionError(err)) {
    throw new ConflictError('系统至少需要保留一位启用中的超级管理员');
  }
  throw err;
}
```

---

## Scenario: Owner Hierarchy, Buyer Role, And Scoped Custom Direct Permissions

### 1. Scope / Trigger

- Trigger: Backend changes touching `users.is_owner`, admin appointment/management, ownership transfer, backup restore/delete authorization, OPA role templates (`buyer`), `orders:read` vs `orders:manage` separation, or custom direct `users.permissions` grants.
- Applies to: `migrations/0124_user_owner_hierarchy.sql`, `migrations/0125_user_role_assignments_buyer_role.sql`, `migrations/0126_user_role_assignments_projection_triggers.sql`, `policy/authz.rego`, `policy/metadata.json`, `functions/lib/db/assertions.js`, `functions/lib/hono/_shared/owner-guard.js`, `functions/lib/hono/_shared/data-scope.js`, `functions/services/AuthSessionService.js`, `functions/api/utils/auth.js`, `functions/services/MemberService.js`, `functions/lib/hono/routes/manage/{members,backups,salespersons}.js`, `functions/lib/hono/routes/manage/orders/index.js`, and `functions/lib/hono/routes/v1/{auth,users}.js`.
- Reason: Flat peer `admin` accounts allow a newly created admin to lock out or delete the founder or overwrite the database via backup restore, while granting raw global direct permissions to store-scoped users leaks cross-store access.

### 2. Signatures

- Schema: `users.is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1))` + unique partial index `idx_users_single_owner ON users(is_owner) WHERE is_owner = 1`.
- Atomic owner invariant: `buildActiveGlobalOwnerInvariantStatement(db) -> D1PreparedStatement` (`functions/lib/db/assertions.js`).
- Ownership transfer API: `POST /api/manage/members/:id/transfer-ownership` with JSON `{ currentPassword: string }`.
- Order read/write split: `GET /api/manage/orders/{,stats,:id,:id/logistics,:id/payments}` -> `requirePermission('orders:read')`; `GET /api/manage/orders/export` and all mutating order/line/payment routes -> `requirePermission('orders:manage')`.
- Destructive backup endpoints: `POST /api/manage/backups/:filename/restore` and `DELETE /api/manage/backups/:filename` require live DB `is_owner = 1` in addition to `admin:full`.

### 3. Contracts

- **Single authoritative Owner check**: All Owner-only guards must verify `users.is_owner = 1` against live D1 (not solely cached JWT claims) so ownership transfer takes effect immediately with zero token-TTL residual window.
- **4 Owner-only boundaries**:
  1. Only the active global Owner may create/grant `admin` role, grant `admin:full` or `users:write` direct permission, or mutate/reset-password/list-sessions/revoke-session/force-logout/disable/delete another `admin` (or Owner) across `/api/manage/members`, `/api/v1/users`, and `/api/manage/salespersons`.
  2. No non-Owner actor (including ordinary `admin`) may mutate or access sessions of the Owner account (`403`).
  3. Only the active global Owner may transfer ownership via `POST /api/manage/members/:id/transfer-ownership`, requiring valid `currentPassword`, target `id !== actor.id`, and target being an active global `admin`. The batch must demote current Owner (`is_owner = 0`) before promoting target (`is_owner = 1`), guard each write with `changes() = 1`, and finish with `buildActiveGlobalOwnerInvariantStatement(db)`.
  4. Only the active global Owner may execute `POST /api/manage/backups/:filename/restore` and `DELETE /api/manage/backups/:filename` (`403` for ordinary `admin`); ordinary `admin` retains list, create, download, validate, and dry-run.
- **Custom direct permissions (`users.permissions`) boundary**:
  - Only global `admin`/Owner may set direct permissions; ordinary `admin` is forbidden from granting `admin:full` or `users:write` (`403`).
  - Direct permissions may only be attached to accounts that hold at least one global role assignment (such as `buyer`, `manager`, `viewer`, `auditor`, `user`, `admin`); attaching direct permissions to pure store-scoped accounts (`store_manager` / `sales` only) is rejected (`400`) to prevent implicit global scope escalation.
- **`buyer` role contract**:
  - Global role with `portal:admin`, `products:{read,manage}`, `files:{read,write}`, `folders:read`, `spaces:read`, `stores:read`, `notifications:{read,write}`, `canViewCost = true`, and `defaultHome = '/admin/goods-overview'`.
  - Must NOT be included in `isGlobalWrite` in `data-scope.js`, so composite `buyer(global) + store_manager(storeA)` remains strictly scoped to `storeA` on `orders:manage` / `users:write`.

### 4. Validation & Error Matrix

- Non-Owner attempts any write/session/token action on Owner -> `ForbiddenError` (`403`).
- Ordinary `admin` attempts to create/grant `admin`, grant `admin:full` / `users:write` direct permission, or mutate/delete/session-manage another `admin` -> `ForbiddenError` (`403`).
- Ordinary `admin` calls backup `restore` or `DELETE /api/manage/backups/:filename` -> `ForbiddenError` (`403`).
- Non-Owner calls `transfer-ownership` -> `ForbiddenError` (`403`).
- Owner calls `transfer-ownership` with wrong password, self target, inactive target, or non-admin target -> `BadRequestError` (`400`; missing target `404`).
- Concurrent state change during `transfer-ownership` batch -> `ConflictError` (`409`) with full rollback preserving existing Owner.
- Assigning non-empty direct `permissions` to a pure store-scoped member -> `BadRequestError` (`400`).
- `buyer` without `orders:read` calls `GET /api/manage/orders` -> `403`; `buyer` with direct `orders:read` calls `GET /api/manage/orders/:id` -> `200`, calls `PATCH /api/manage/orders/:id` / `GET /api/manage/orders/export` / `GET /api/manage/customers` -> `403`.

### 5. Good/Base/Bad Cases

- Good: Owner creates ordinary `admin` B, transfers ownership to B with valid password, then new Owner B demotes former Owner A to `sales` -> succeeds cleanly while strictly 1 active Owner exists throughout.
- Good: Ordinary `admin` B creates a `buyer` with custom direct `permissions: ['orders:read']`; buyer lands on `/admin/goods-overview`, creates purchase orders, inspects order details read-only, and gets `403` on order edits, export, customers, and receivables.
- Bad: Ordinary `admin` B disables or deletes Owner A, promotes a `user` via `permissions: ['admin:full']`, or triggers `POST /api/manage/backups/:filename/restore`.
- Bad: Putting `buyer` into `isGlobalWrite`, allowing `buyer(global) + store_manager(storeA)` to manage orders in `storeB`.

### 6. Tests Required

- OPA Rego tests (`policy/tests/authz_test.rego`) covering `buyer`, `orders:read` vs `orders:manage`, and composite `buyer + store_manager` store isolation.
- `init-database-bootstrap-consistency.test.js` asserting `users.is_owner`, `idx_users_single_owner`, `user_role_assignments` `buyer` CHECK constraint, and projection triggers parity across `0124`–`0126` and `init-database.sql`.
- Real SQLite integration tests covering: Owner bootstrap & migration backfill, ordinary `admin` blocked (`403`) from touching Owner/peer `admin`/granting `admin` or `admin:full` or `users:write`/restoring or deleting backups, `transfer-ownership` validation & atomic rollback & full handover lifecycle, and `buyer` + custom `orders:read` end-to-end read-only isolation.

### 7. Wrong vs Correct

#### Wrong

```js
// Trusts JWT claim only, allows peer admin to delete founder or restore DB.
if (actor.role === 'admin') return true;
```

#### Correct

```js
const actorIsOwner = await this._resolveActorIsOwner(actor);
if (targetIsOwner && !isSelf) {
  throw new ForbiddenError('主理人账户受最高级别保护，无权修改或操作');
}
if (!actorIsOwner && !isSelf && (targetHasAdmin || nextHasAdmin || grantsOwnerOnlyDirectPerm)) {
  throw new ForbiddenError('仅主理人可管理或授予超级管理员权限');
}
```

---

## Scenario: Preorder Dual-Stage Triage And Visual Fail-Closed Contract

### 1. Scope / Trigger

- Trigger: Backend or cross-layer work touching `PreorderRuleCheckService`, `PreorderVisualTriageService`, `preorder_visual_triage_results`, `preorder_visual_triage_requested` Outbox events, `preorderVisualTriage` consumer, `POST /api/sales/orders/precheck`, `GET /api/manage/orders/:id/precheck`, or `/api/manage/preorder-triage/*`.
- Applies to: order creation batches (`SalesOrderApplicationService.prepareCreateBatch`, `OrderCommandService.prepareManagedOrderCreateBatch`), domain event catalog / consumer registry changes, purchase-cost visibility, and new `env.*` keys.
- Reason: Preorders mix cost-bearing procurement clues (historical purchase price, supplier) with sales-facing views and store-scoped roles, and attach extra statements to order-create batches that must never exceed D1 limits or break order creation when visual search degrades.

### 2. Signatures

- Migration & schema: `migrations/0132_preorder_visual_triage_results.sql` → table `preorder_visual_triage_results` (`UNIQUE(order_id, order_line_id)`, `status IN ('pending','ready','linked','sourcing_confirmed')`, `run_seq`; FK lifecycle: `order_id` is `ON DELETE CASCADE` while `order_line_id` is a plain non-FK column with index `idx_preorder_visual_triage_order_line` — this prevents routine `order_lines` DELETE+re-INSERT rewrites from cascading away human review conclusions); always mirrored in `scripts/init-database.sql` and `PreorderVisualTriageResultRow` in `functions/types/entities.ts` (`DatabaseTableRowMap`).
- Rule service: `PreorderRuleCheckService.evaluateLines({ lines, storeId, deadline, scope, viewerStoreIds })` and `evaluatePersistedOrder({ order, lines, scope, viewerStoreIds })` (`functions/services/PreorderRuleCheckService.js`).
- Triage service: `processOutboxEvent({ env, event, visualSearchService?, executionCtx? })`, `prepareConfirmLink(...)`, `prepareConfirmSourcing(...)`, `prepareRerun(...)` (`functions/services/PreorderVisualTriageService.js`).
- Event & consumer: `DOMAIN_EVENT_CATALOG.preorder_visual_triage_requested = { version: 1, consumers: ['preorderVisualTriage'] }`; `DOMAIN_OUTBOX_CONSUMER_REGISTRY.preorderVisualTriage` in **Stage 3**, `enabled: true`, `replayable: true`, `leaseMs: 180_000`, `claimBatchSize: 2` (5-image serial searches must never exceed lease without checkpoint persistence). Env tuning: `PREORDER_TRIAGE_SEARCH_TIMEOUT_MS` (default 20000), `PREORDER_TRIAGE_BATCH_BUDGET_MS` (default 45000).
- Env keys (registered in `functions/lib/config/env-schema.js` and commented in `.dev.vars.example`): `PREORDER_TRIAGE_HIGH_SCORE` (default `0.85`), `PREORDER_TRIAGE_MEDIUM_SCORE` (default `0.65`); rule lead-time setting `SystemSettings` key `procurement.default_lead_time_days` (default `7`).
- APIs:
  - `POST /api/sales/orders/precheck` (`salesAuthMiddleware`, registered in `audit-route-exclusions.js` as `non_mutating_post`)
  - `GET /api/manage/orders/:id/precheck` (via `manage/orders` → `orders:read`)
  - `GET /api/manage/preorder-triage`, `POST /api/manage/preorder-triage/:resultId/{confirm,confirm-sourcing,rerun}` (`domain: 'preorder-triage'`, `targetType: 'order'`, `severity: 'high'`).

### 3. Contracts

- **Stage 1 (pure rules, soft warnings only, never block order submission)**:
  - Variant `moq`/`order_step`/`pack_size` are read from D1 (`validateOrderQuantity`, backed by exact BigInt CRT solver `getSuggestedOrderQuantity` — no 50k search window cap, returns `null` when no integer solution exists), never trusted from client input. Unsolvable MOQ/step/pack combinations set `suggestedQuantity: null` and `constraintsFeasible: false` (never a fake suggestion). Precheck line cap is `100` (`MAX_PRECHECK_LINES`); `summary` exposes `totalInputLines` and `truncated` in addition to evaluated `totalLines`. Unbound lines (`!variantId`), cancelled lines, inactive/archived variants (`status !== 'active'`) and non-sellable products return `status: 'skipped'` (`VARIANT_NOT_FOUND` / `UNBOUND_LINE` / `CANCELLED_LINE`) and do not count in `summary.warningCount` (no fake MOQ suggestion or peer-stock clue). Stage-1 `POST /api/sales/orders/precheck` enforces ORD-08 Fail-Closed: unified non-global sales accounts with `salesStoreIds.length === 0` (revoked store grants) get `403` and never fall back `viewerStoreIds` to legacy `salesperson.storeId` (authoritative `salesStoreIds` array always drives `viewerStoreIds`).
  - Transfer visibility reuses `StoreInventoryService.resolveVisibleStoreInventory` `visibilityMode`: `off` returns `status: 'not_visible'` and `stores: []`; `availability_only` returns `totalAvailableQty: null` and `onHand: null` (never exact peer quantities); candidate stores must satisfy `is_active = 1 AND has_local_inventory = 1 AND share_inventory_to_peers = 1` and exclude the ordering store (`store_id <> currentStoreId`, or exclude `viewerStoreIds` if `storeId` is null). Peer store rows use per-variant `ROW_NUMBER() OVER (PARTITION BY variant_id ...)` Top-10 rather than a global `LIMIT 2000` that truncates low-stock variants.
  - Deadline uses CN calendar days (`UTC+8`): `< leadTimeDays` → `redline` (`< 0` → `DEADLINE_PASSED`), `< leadTimeDays + ceil(leadTimeDays*0.5)` → `warning` (`TIGHT_LEAD_TIME`), missing date → `unknown` (`NO_DEADLINE`).
  - Lead time priority: product `specifications.lead_time_days` / `leadTimeDays` > `SystemSettings` `procurement.default_lead_time_days` > `7`.
- **Stage 2 (same-batch Outbox, Fail-Closed, human-in-the-loop)**:
  - Unbound lines with a non-external R2 image file ID get `preorder_visual_triage_results` placeholder rows (`status='pending'`) + `domain_outbox` + `outbox_consumer_jobs` inside the **same** `statements` array as `orders`/`order_lines` (built via leaf module `preorder-triage/preorder-triage-events.js` so no ESM import cycles are introduced with `DomainOutboxPublisher`).
  - **Order & line state guards on Stage-2 write actions**: `confirmLink` allows orders only in `pending`/`confirmed` (`status <> linked` idempotent replay for the same variant still returns `alreadyLinked: true`); `order_lines` write asserts `variant_id IS NULL`, `ordered_qty = ?` (guards concurrent quantity edits on `confirmed` orders), zero `procured/received/shipped/cancelled/reserved_qty` and `display_status <> 'cancelled'`; `orders` write asserts `WHERE id = ? AND archived_at IS NULL AND status = ?` (`orderRow.status` snapshot) so a concurrent `confirmed -> void` (or reverse) fails the assertion and rolls back the whole batch — never creating a dead reservation on a voided order or a missed reservation on a newly confirmed order. `mapBatchError` maps `normalizeInventoryWriteError` and `isPreviousWriteAssertionError` to `409 ConflictError`. `confirmSourcing` and `rerun` both enforce SQL-level `EXISTS (SELECT 1 FROM orders ... archived_at IS NULL AND status NOT IN (...))` guards; an idempotent `sourcing_confirmed` replay (`statements.length === 0`) short-circuits without emitting Outbox or duplicate audit rows. `rerun` (`status <> 'linked'`) additionally requires the order line to exist, remain unbound (`variant_id IS NULL`), not cancelled, and the order to be non-terminal.
  - **Archived filtering & edit sync**: queue `_queryRows`, `storeIds` subquery, `orderId` lookup, `_loadPendingResultRows` and `processOutboxEvent` all exclude `orders.archived_at IS NOT NULL` (archived orders return `ORDER_ARCHIVED_OR_MISSING` skip in consumer). Order updates (both explicit `hasExplicitLines` and non-explicit header `variantId`/`fileIds` edits) run `buildOrderUpdateVisualTriageStatements`: keep `linked` conclusions **only** when the line remains non-cancelled and bound to the same variant (unbinding a line back to unbound, cancelling, or rebinding deletes the stale `linked` card so unbound photo lines rebuild cleanly and never deadlock `rerun`); delete/rebuild non-`linked` cards for newly bound/cancelled lines, removed/externalized images (`!targetImage`), or changed images; honor `maxStatementBudget - extraStatementSlots` strictly (never exceed 100 D1 statements); and emit `preorder_visual_triage_requested` Outbox **only** when at least one new/reset target placeholder is written. `GET /api/manage/orders/:id/precheck` `visualTriageSummary` skips cancelled lines and counts an unbound image line as covered whenever it has **any** existing triage card (`pending`, `ready`, `linked`, `sourcing_confirmed`), so `sourcing_confirmed` or cancelled lines never falsely flip `capped: true`.
  - Budget guard: `maxStatementBudget = 100 - (baseStatements.length + extraStatementSlots)`; cap `affordableTargets <= min(5, floor((budget-2)))` so triage statements + 2 idempotency-finalize statements never push a create batch over 100 statements.
  - Confidence mapping on `topScore` (candidate `similarity` top 1, default thresholds `0.85`/`0.65`): `high` → `link_history`; `medium` → `compare_candidates`; `<0.65` or degraded → `low` → `new_sourcing`. **Never auto-bind an order line inside the consumer.**
  - Degradation boundary: R2 missing/oversize (`body.cancel()` called) / invalid magic / `VISUAL_SEARCH_*` 503 or 429 / search errors are caught **inside** the consumer and persisted as `status='ready'`, `confidence_tier='low'`, `recommended_action='new_sourcing'`, `error_message=<sanitized code>` (normal `markPublished`, no dead-letter). **Only D1 persistence errors rethrow** to Outbox lease retry.
  - Concurrency fencing: consumer write uses `WHERE id = ? AND status = 'pending' AND run_seq = ?` (no abort on 0 changes — skips stale results when human already confirmed or manual rerun bumped `run_seq`). Manual `rerun` increments `run_seq` and writes a fresh Outbox event in one CAS batch.
  - Link-back atomic batch: CAS updates on result row (`status='ready'` → `'linked'`), `order_lines` (`variant_id IS NULL`, zero procured/received/shipped/cancelled/reserved progress, `display_status <> 'cancelled'`), and header `orders` (`AND status = ?` order snapshot CAS; single-line sets `product_id`+`variant_id` together to satisfy `trg_orders_variant_binding_update`; multi-line keeps header binding columns `NULL`) followed by `buildPreviousWriteAssertionStatement`, plus `DemandService.buildSyncStatements` transitions and `refreshProjectionsByVariantIds` in `onSuccess`. `unit_price` and `snapshot_name` are preserved; `current_data`/`order_payloads` are intentionally left untouched per PRD (avoid trigger side effects). Never write `inventory_balances.reserved` directly.
- **Cost / supplier visibility & buyer vs store_manager**:
  - Every Stage-2 read or write response (including `visualTriage` embedded in `GET /api/manage/orders/:id/precheck` and all `/api/manage/preorder-triage/*` routes) requires `scope.canViewCost === true` OR OPA `products:manage`, plus `assertOrderInRequestScope`.
  - Because `buyer` has `products:manage` and `canViewCost = true` but no default `orders:read`/`orders:manage`, triage endpoints live under `/api/manage/preorder-triage` guarded by `requireAnyPermission(['orders:manage', 'products:manage'])` (writes) instead of under `/api/manage/orders` alone.
  - `store_manager` and `viewer` (`canViewCost = false`) only see Stage-1 rules (`visualTriage: null`, `visualTriageVisible: false`) and get `403` on Stage-2 endpoints. Sales endpoints never include cost, purchase price, or supplier fields.
- **Env Schema SSOT**: every new `env.*` key referenced anywhere under `functions/` production `.js` must be registered in `functions/lib/config/env-schema.js` (`env-schema.test.js` fails the whole unit suite on unregistered keys), and non-secret tuning defaults must use optional schemas (e.g. `floatString`) rather than required secrets.

### 4. Validation & Error Matrix

| Case | Expected behavior |
|---|---|
| Sales `precheck` `storeId` not in `salesperson.salesStoreIds` (non-global writer) | `403 ForbiddenError` (before any query), never leaks other store stock |
| Anchor store missing/inactive/`allow_cross_store_inventory_view = 0` | `visibilityMode = 'off'`, `transfer.status = 'not_visible'`, `stores = []` |
| Anchor `availability_only` mode | `transfer.totalAvailableQty = null`, `stores[i].onHand = null`, `status = 'available'` when count > 0 |
| Consumer hits `VISUAL_SEARCH_INDEX_NOT_READY` / `VISUAL_SEARCH_QUOTA_EXCEEDED` / missing R2 object | Row persisted `status='ready'`, `confidence_tier='low'`, `recommended_action='new_sourcing'`, sanitized `error_message`, job published |
| Consumer D1 write fails | Error rethrown → Outbox job retried by dispatch service |
| Confirm link on `status='pending'` / `'sourcing_confirmed'` / different-variant `'linked'` | `409 ConflictError` (`AppError` 409 via `runIdempotentCommand` `mapDomainError` or global `errorHandler`) |
| Concurrent line bind between `prepareConfirmLink` read and `db.batch` | `changes()=0` assertion throws `malformed json` → whole batch rolled back → mapped to `409 ConflictError` |
| `store_manager` calls `POST /api/manage/preorder-triage/:id/confirm` | `403 ForbiddenError` from `assertCanViewVisualTriage`, no line mutation |

### 5. Good/Base/Bad Cases

- Good: 3 unbound image lines in a 20-line order → only budget-fitting target placeholders + 1 `preorder_visual_triage_requested` event are appended in the order-create batch; bound lines never enqueue visual triage.
- Good: two unbound lines share the same photo → grouped by `image_file_id` in `processOutboxEvent` so `VisualSearchService.searchByImage` (and its SHA-256 KV cache) is invoked once per image.
- Base: order has only bound `variantId` lines → zero triage placeholder/outbox statements added, create batch byte-for-byte unchanged from pre-feature behavior.
- Bad: registering `preorderVisualTriage` as `replayable: false` (breaks `OutboxSotaContracts` which asserts every catalog consumer is replayable), or putting a raw `c.get('user')` object into Outbox payload.
- Bad: returning exact peer `onHand` to a `availability_only` store viewer, or returning `candidates` purchase clues to `store_manager` because they hold `orders:read`.

### 6. Tests Required

- `PreorderRuleCheckService.test.js` (real SQLite via `createRealSqliteD1`): global vs `off` vs `availability_only` visibility, `share_inventory_to_peers = 0` / `has_local_inventory = 0` / current-store exclusion, MOQ suggestion (`validateOrderQuantity` parity), deadline redline/warning/ok boundaries, product spec > setting > default lead-time priority, cancelled-line exclusion, and regex scan of JSON output proving zero cost/supplier strings.
- `PreorderVisualTriageService.sqlite.test.js`: sales & admin create same-batch placeholder + outbox + job rows; high/medium/low tiers; 4-clue values (last/min purchase price, upstream supplier, peer stock, merge order counts/qty); 5 Fail-Closed degradation cases returning normally with sanitized `error_message` and cancelling oversize bodies; `run_seq` stale-run skip; link-back reservation net delta via `DemandService` on real SQLite; concurrent-bind batch rollback via `isPreviousWriteAssertionError`.
- Route integration tests with **real OPA WASM** (`evaluateUserPermission`) and real SQLite `runIdempotentCommand` + `scheduleAuditEvent` flush: buyer `products:manage` access on `/api/manage/preorder-triage/*` and `403` on `/api/manage/orders/:id/precheck` without `orders:read`; `store_manager` `visualTriage: null` and `403` on confirm; audit rows persisted in `audit_logs`.
- Mandatory gates: `init-database-bootstrap-consistency.test.js`, `pnpm test:audit`, `pnpm qa:all`, and `node --no-experimental-strip-types --input-type=module -e "import('./functions/lib/hono/app.js')"`.

### 7. Wrong vs Correct

#### Wrong

```js
// Non-atomic post-create outbox publish + overwriting whatever row exists on consumer write:
await fetch('/api/manage/preorder-triage/run', { method: 'POST' });
await db.prepare("UPDATE preorder_visual_triage_results SET status = 'ready', candidates_json = ? WHERE id = ?")
  .bind(json, row.id).run();
// Directly mutating reserved stock on link-back:
await db.prepare('UPDATE inventory_balances SET reserved = reserved + ? WHERE variant_id = ?').bind(qty, variantId).run();
```

#### Correct

```js
// Same-batch placeholder + outbox statements returned into create batch (bounded by D1_MAX_BATCH_SIZE),
// and fenced consumer CAS write:
const res = await db.prepare(
  `UPDATE preorder_visual_triage_results SET status = 'ready', candidates_json = ?, updated_at = ?
   WHERE id = ? AND status = 'pending' AND run_seq = ?`
).bind(json, nowMs, row.id, row.run_seq).run();

// Link-back delegates reservation ledger to DemandService inside one atomic batch:
const { statements: demandStatements } = this.demandService.buildSyncStatements(transitions, { timestamp });
return { statements: [...lineCasStatements, ...demandStatements, ...triageCasStatements, ...outboxStatements], responseBody };
```

---

## Scenario: Overseas Buyer Procurement Advice Card And Provenance Contract

### 1. Scope / Trigger

- Trigger: Work touching `ProcurementAdviceService`, `shared/utils/procurement-baseline.js`, `shared/utils/procurement-intel.js`, `procurement-intel/intel-source-fetcher.js`, `procurement_intel_sources` (migration `0133_`), `/api/manage/procurement-advice` routes, or `ProcurementAdviceCard.vue`.
- Applies to: internal deterministic replenishment baseline, whitelist external source CRUD/fetching, optional search provider adapters, LLM cross-lingual extraction, KV caching, and purchase drawer read-only UI.

### 2. Signatures

- Pure baseline: `computeProcurementBaseline({ onHand, reserved, inTransitQty, totalDemand, sold30dGlobal, sold60dGlobal, sold30dStore?, sold60dStore?, hasStoreContext?, month, category?, name?, brand?, leadTimeDays?, targetCoverageDays?, moq?, orderStep?, packSize? })` in `shared/utils/procurement-baseline.js` (only imports `./inventory-gap.js` and `./purchase-order-constraints.js`).
- Pure provenance guard: `normalizeProvenanceUrl(url)`, `buildAllowedSourceUrlSet(urls)`, `validateIntelProvenance(rawItems, allowedUrls, { sourceNameByUrl, sourceLanguageByUrl, fallbackLanguage })`, `buildProcurementIntelCacheKey({ productId, variantId, sourceHash })` in `shared/utils/procurement-intel.js`.
- Safe fetcher & search: `fetchIntelSourcePage({ url, language, timeoutMs, maxResponseBytes, maxTextChars, fetchImpl })` and `createProcurementSearchProvider(env, { fetchImpl, timeoutMs })` (`intel-source-fetcher.js`).
- Service: `new ProcurementAdviceService(db, deps).getAdvice({ productId?, variantId?, storeId?, refresh?, env? })` (`functions/services/ProcurementAdviceService.js`).
- API: `GET /api/manage/procurement-advice?variantId=|productId=&storeId=&refresh=`, plus `GET|POST /sources` and `PUT|DELETE /sources/:sourceId` under `app.use('*', requirePermission('products:manage'))` (`functions/lib/hono/routes/manage/procurement-advice.js`).
- Env keys (`functions/lib/config/env-schema.js`): `PROCUREMENT_INTEL_SEARCH_PROVIDER` (`'none'` default, `'brave'`, `'tavily'`), `PROCUREMENT_INTEL_SEARCH_API_URL`, `PROCUREMENT_INTEL_FETCH_TIMEOUT_MS` (default 4500), `PROCUREMENT_INTEL_LLM_TIMEOUT_MS` (default 9000), `PROCUREMENT_INTEL_CACHE_TTL_SECONDS` (default 21600); Secret `PROCUREMENT_INTEL_SEARCH_API_KEY` in `ENV_SECRET_KEYS` (never in `wrangler.toml` `[vars]`).

### 3. Contracts

- **Deterministic baseline (zero LLM)**:
  - `available` derived via `computeInventoryGap` (`on_hand - reserved`); `inTransitQty` sums `po.status IN ('ordered','shipping')` unreceived/uncancelled quantity (matches `PurchaseSuggestionRepository`); `totalDemand` sums `variant_demand_projection.total_demand` (matches `PurchaseSuggestionService`).
  - 30/60d velocity uses `inventory_events ie INDEXED BY idx_inventory_events_variant_occurred_at` with `ie.event_type='order_shipment' AND quantity_delta < 0` `SUM(ABS(quantity_delta))` and `occurred_at >= cutoff` single-pass conditional SUM (`INDEXED BY` prevents SQLite planner from choosing `idx_inventory_events_event_type_occurred_at` and scanning all-store 60d shipment events per variant chunk). Store velocity joins `orders o ON o.id = ie.source_id` (`source_type = 'order'`, `o.store_id = ?`, `o.archived_at IS NULL`).
  - Blend weights: global `daily30*0.65 + daily60*0.35`; with store context `global*0.4 + store*0.6`. Season factors come from `SEASONAL_CATEGORY_PROFILES` (`light_summer`, `warm_winter`, `fragrance_gifting`, fallback `all_season` = `1.0`, clamped `0.5..1.6`).
  - **Anti-double-count rule**: `rawBaselineQty = max(velocityReplenishmentNeed, orderNetGap)` (never sum). Align positive result via `getSuggestedOrderQuantity` with MOQ/step/pack. When MOQ/step/pack constraints are unsolvable (`rawBaselineQty > 0` with no integer solution), `baselineQty` is `null` and `breakdown.constraints.feasible` is `false` (frontend renders localized infeasible text, `formulaNotes` never interpolates `"null"`). `leadTimeDays` is capped at `365` consistently with `LEAD_TIME_MAX_DAYS`. `currentCoverageDays` is `null` when `blendedDaily === 0` (never `Infinity`).
- **Outbound fetch & AI safety**:
  - Force `allowHttp: false` and `rejectRedirect: true` through `safeExternalFetch` (wraps `assertSafeExternalUrl` + `buildSafeExternalFetchOptions`); cancel `response.body` on non-2xx, unsupported content-type, or oversize responses; read stream with bounded byte accumulator and `reader.cancel()` on limit exceed.
  - Source CRUD rejects non-HTTPS, private/loopback/metadata IPs and userinfo URLs at write time via `assertSafeExternalUrl(url, { allowHttp: false })` (store canonical `validated.toString()`).
  - LLM calls must resolve credentials via `createAIConfigService(db, env).resolveRuntimeEnv()` (merges encrypted D1 `SystemSettings` AI config + host env), pass a **shallow copy** `llmEnv` with `AI_RETRY_MAX_RETRIES: '0'` and `AI_REQUEST_TIMEOUT_MS` matching the outer `AbortController` timeout (`clearTimeout` in `finally`). Never mutate `env`.
  - **No internal cost exfiltration**: prompts sent to external LLM contain only public catalog fields (`brand`, `productName`, `series`, `category`, `sku`, `variantOptions`) and public fetched page text — never `cost_price`, `lastPurchasePrice`, or supplier internal costs.
- **Code-level provenance & KV cache**:
  - Every item's `sourceUrl` is normalized and MUST exist in the real fetched URL set; hallucinated same-domain un-fetched paths, lookalike domains, `javascript:` URLs or missing URLs are dropped and counted in `provenanceDroppedCount`.
  - `sourceName` and `language` are looked up from server-side source maps (safe `Map` lookup, never LLM self-reported values).
  - KV cache (`env.AI_KV || env.KV`, key `procure:advice:intel:v1:...`, TTL `21600s` default) stores `sourceUrls`, `sourceNameByUrl`, `sourceLanguageByUrl` alongside `items`. On read, re-run `validateIntelProvenance` against `cached.sourceUrls` to reject poisoned/tampered cache entries. `ok`/`degraded` results cache with normal TTL; `unavailable` results write a short negative cache (`expirationTtl: 180s`) to prevent hammering broken sources, and `refresh=1` enforces a 30s per-target cooldown in KV (key TTL `60s`, minimum Cloudflare KV TTL). **Cache poisoning guards**: client `externalSignal?.aborted` aborts in-flight fetch/LLM and **never persists** negative cache or cooldown to KV (callers disconnecting never poison shared cache); a failed `refresh=1` negative result **never overwrites** an existing revalidated `ok`/`degraded` positive cache entry in KV (cooldown marker still written). Client disconnect `LLM_REQUEST_FAILED` is reported distinctly from `LLM_TIMEOUT` (listeners removed in `finally`).
  - Source list & scope contract: `whitelistSources` sort must prioritize exact `product_id` matches before `sort_order`/`created_at` and `.slice(0, 4)` so generic sources never crowd out exact product sources; skip external `searchProvider.search` when whitelist candidates already fill `MAX_FETCH_URLS_PER_REQUEST` (4). External client `signal` is forwarded to page fetch and supported search providers. `GET /` uses `resolveActionScope(user, 'products:manage')` (not write `dataScope`, which wrongly restricts `buyer(global) + store_manager(store)`); all `/sources` CRUD handlers require `resolveActionScope(user, 'products:manage').mode === 'global'` (blocks store-scoped API keys/roles from mutating site-wide sources).
  - HTML cleaning order in `htmlToBoundedText` (updated — do NOT decode entities before tag stripping, which deletes price ranges like `&lt;100-200&gt;`): strip `<script>` blocks/comments and real HTML tags on the **raw HTML** FIRST, THEN decode HTML entities **once** (`decodeHtmlEntitiesOnce`), and finally replace all remaining `<`/`>` with full-width `＜`/`＞` **without a second tag-strip pass** (`&lt;/SOURCE&gt;` becomes `＜/SOURCE＞` and can never break out of `<SOURCE>`, while `&lt;100-200&gt;` survives as `＜100-200＞`). Response decoding uses `TextDecoder` (same instance across chunks with `{ stream: true }`) selected from `Content-Type` charset / `<meta charset>` (`utf-8` default, `shift_jis`, `euc-jp`, `iso-8859-1` supported, unknown falls back `utf-8`); search API JSON bodies are read via `readBoundedResponseText` (1MB cap) not unbounded `response.json()`. Prompt `<SOURCE url="...">` attribute preserves literal `&` (`escapeUrlAttribute` only escapes `"`/`<`/`>`), and `validateIntelProvenance` performs one strict `&amp;` → `&` fallback match against `allowedNormSet` if direct match misses (still exact allowlist membership only). Signal enums are `new_arrival | promotion | stockout | price_anchor | trend | other`. `validateIntelProvenance` checks non-empty `originalQuote` (whitespace-folded) is a substring of that `sourceUrl`'s `pageTextByUrl` body — non-substring quotes are nulled (`originalQuote: null`) without discarding the whole item. `normalizeProvenanceUrl` aligns with WHATWG URL (UTF-8 percent-encoding, dot-segment collapse, leading-zero default port stripping) while rejecting all whitespace/userinfo/non-http(s). Only `product_variants.status = 'active'` variants participate in product-level aggregation, with representative MOQ/step/pack taken from the representative active variant.
- **Silent degradation & statuses**:
  - `intelStatus: 'ok' | 'degraded' | 'unavailable'`. Partial fetch failure, search failure or partially filtered conclusions with >=1 verified item → `'degraded'`. Zero sources (`NO_ENABLED_SOURCES`), all fetches failed (`ALL_SOURCES_UNREACHABLE`), AI unconfigured (`AI_NOT_CONFIGURED`), LLM timeout (`LLM_TIMEOUT`), parse failure (`LLM_PARSE_FAILED`), or all items provenance-rejected (`NO_VERIFIED_SOURCES`) → `'unavailable'` with full `baseline` and HTTP 200 (never 5xx).
- **Frontend UI contract**:
  - `ProcurementAdviceCard.vue` is read-only (emits nothing, never mutates PO/order), accepts `items: [{ productId, variantId, name, sku }]`, folds/unfolds via `AppButton`, and calls `openInNewTab(item.sourceUrl)` (`src/utils/browser.ts`) for provenance links. Embedded below `PurchaseOrderDetailSummary` in `PurchaseOrderDetailDrawer.vue` and below summary cards in `PurchaseOrderSuggestionsDrawer.vue` via minimal `adviceItems` computed.

### 4. Validation & Error Matrix

| Case | Expected result |
|---|---|
| No `products:manage` (`store_manager`, `viewer`) calls `/api/manage/procurement-advice*` | `403` from OPA `requirePermission('products:manage')` (`401` if unauthenticated) |
| Source create/update URL is `http://`, `127.0.0.1`, `169.254.169.254`, `10.x`, or has userinfo | `400 BadRequestError`, row not inserted/updated |
| External page fetch returns 301/302 to internal URL | `rejectRedirect: true` blocks redirect (`REDIRECT_BLOCKED`), no follow-up fetch, treated as source failure |
| Custom search API URL override points to private IP | Rejected by `assertSafeExternalUrl` before request; search API key never sent to private host |
| All candidate pages fail HTTP/timeout | `intelStatus='unavailable'`, `reasonCode='ALL_SOURCES_UNREACHABLE'`, `aiCaller` not invoked, HTTP 200 with `baseline` |
| LLM hangs past `PROCUREMENT_INTEL_LLM_TIMEOUT_MS` | `AbortController` aborts request -> `LLM_TIMEOUT`, `unavailable`, timer cleared in `finally` |
| LLM returns valid JSON but all `sourceUrl`s fabricated | `unavailable`, `NO_VERIFIED_SOURCES`, `provenanceDroppedCount` > 0, not cached |

### 5. Good/Base/Bad Cases

- Good: two whitelist sources succeed, LLM returns 3 items of which 1 has a fabricated subdomain URL -> `intelStatus='degraded'`, 2 verified items shown, `provenanceDroppedCount=1`, KV caches verified items with source metadata.
- Base: `PROCUREMENT_INTEL_SEARCH_PROVIDER` unset (defaults `'none'`) -> no external search call is made; advice relies purely on whitelist sources.
- Bad: trusting `item.sourceName` from LLM JSON (allows fake attribution even when URL is real); summing `velocityReplenishmentNeed + orderNetGap` (double counts demand); returning 503 when `procurement_intel_sources` is empty or LLM key missing (blocks buyer approval drawer).

### 6. Tests Required

- Pure math tests (`procurement-baseline.test.js`): exact blended daily velocity, store weighting, seasonal factors, `max` anti-double-count check, MOQ alignment, `currentCoverageDays = null` on zero velocity.
- Provenance tests (`procurement-intel.test.js`): same-domain un-fetched path, lookalike domain, subdomain forgery, `javascript:`/`127.0.0.1` URLs dropped; `sourceName`/`language` overridden from code; prototype-safe lookup maps.
- Fetcher tests (`procurement-intel-fetcher.test.js`): SSRF blocked before `fetchImpl`, `init.redirect === 'manual'` and `AbortSignal` asserted, 3xx rejected, body `cancel` spied on 404/PDF/oversize, search API key never sent to private custom URL.
- Service integration on real SQLite (`ProcurementAdviceService.test.js`): exact `inTransit` excludes `arrived` POs, 30/60d and store velocity cutoffs, prompt excludes seeded `cost_price` value, KV 0-fetch cache hit + tampered cache rejection + `refresh=1`, `unavailable` without LLM call on source/AI failures, real `AbortController` timeout (`LLM_TIMEOUT`), outer `INTEL_INTERNAL_DEGRADED` guard.
- Route tests with real OPA (`procurement-advice-routes.test.js`): buyer vs `store_manager`/`viewer` RBAC, full real `callAI` gateway against stubbed global `fetch`, non-HTTPS/private CRUD URLs rejected with 400, `audit_logs` rows written for create/update/delete.

### 7. Wrong vs Correct

#### Wrong

```js
// Trusting LLM source attribution and caching failures directly into KV without revalidation:
await kv.put(cacheKey, JSON.stringify(llmOutput));
return c.json(llmOutput);
// Passing full env (or mutating it) and omitting explicit signal timeout:
env.AI_REQUEST_TIMEOUT_MS = '60000';
await callAI(messages, [], env);
```

#### Correct

```js
// Verify provenance in code, then cache only verified results with provenance metadata for re-check:
const validated = validateIntelProvenance(parsedItems, fetchedUrlStrings, {
  sourceNameByUrl,
  sourceLanguageByUrl,
  fallbackLanguage: 'en',
});
if (validated.items.length === 0) return unavailableIntel('NO_VERIFIED_SOURCES');
const record = { ...okIntel(validated.items), sourceNameByUrl, sourceLanguageByUrl };
await kv.put(cacheKey, JSON.stringify(record), { expirationTtl: 21600 }).catch(() => {});

// Shallow-copy runtime env + independent AbortController deadline cleaned up in finally:
const controller = new AbortController();
const timer = setTimeout(() => controller.abort('intel-timeout'), llmTimeoutMs);
try {
  const llmEnv = { ...resolvedAiEnv, AI_REQUEST_TIMEOUT_MS: String(llmTimeoutMs), AI_RETRY_MAX_RETRIES: '0' };
  aiRes = await callAI(messages, [], llmEnv, { signal: controller.signal });
} finally {
  clearTimeout(timer);
}
```

---

## Scenario: Independent Repo Tooling And HITL Sandboxed TDD Contract

### 1. Scope / Trigger

- Trigger: Adding or modifying repository automation toolchains under `tools/` (specifically `tools/defect-triage/` + `.github/workflows/defect-triage-hitl.yml`), webhook ingest, AI triage, local approval gates, or `git worktree` TDD sandboxes.
- Applies to: Any workflow where an AI proposes code changes inside a local sandbox and pushes branches or opens pull requests.

### 2. Signatures

- State store: `new StateStore({ stateDir })` (`tools/defect-triage/state-store.mjs`) with atomic tmp+rename JSON writes, `isDuplicate(key, nowMs)` (TTL + max entries), `upsertFeaturePoolItem(item)` (keyed by `id`/`ticketId`), `saveCard/getCard`, `saveApproval/getApproval`, `hashObjectSha256(obj)`.
- Protected paths: `isProtectedPath(relPath)`, `isTestFilePath(relPath)`, `validateSandboxFileWrites(files, { phase: 'test' | 'fix' })`, `assertPathInsideWorktree(worktreeRoot, relPath)` (`protected-paths.mjs`).
- HITL gates: `GATE1_LABEL = 'hitl:approved-fix'`, `verifyGate1Approval({ ticketId, rootCauseCard, labels, labelActor, labelAppliedAt, stateStore })`, `recordLocalApproval(...)`, `assertRemotePrGate({ allowRemotePr, env, branchName, baseBranch })` (`hitl-gates.mjs`).
- Sandbox: `runDefectSandboxFix(options)`, `createSandboxWorktree`, `cleanupSandboxWorktree`, `inspectWorktreeChanges` (`sandbox.mjs`); `runCommand(cmd, argsArray, opts)` using `spawn(..., { shell: false })`.

### 3. Contracts

- **Zero main-runtime coupling & zero new dependencies**: `tools/` uses only Node built-ins; `functions/` and `src/` never import `tools/`; `pnpm-lock.yaml` stays untouched (only `package.json` `lint`/`lint:fix` scripts include `tools`). Tool tests live in `test/__tests__/` so `pnpm test:unit:run` and `pnpm lint` execute them automatically (`pnpm lint` covers `tools` directly). For `eslint.config.js` Node globals coverage include `tools/**/*.mjs` — do not add redundant `/* global ... */` header comments on `.mjs` files (causes `no-redeclare`).
- **Canonical hash roundtrip stability**: `hashObjectSha256` (`stableStringify`) must match `JSON.parse(JSON.stringify(obj))` semantics (skip `undefined` object properties), otherwise an object with optional `undefined` fields hashed in memory fails its own `rootCauseHash` integrity check after `StateStore.saveCard` → `getCard` JSON roundtrip.
- **Webhook fail-closed**: `createDefectWebhookServer` throws when `secret` is missing; HMAC-SHA256 hex verified via `crypto.timingSafeEqual` on raw request bytes **before** `JSON.parse`; `Content-Length` and streaming byte caps both reject with `413` without double-sending headers; dedup persisted via `stateStore.isDuplicate` so duplicate deliveries never re-invoke `onTicket`. Feishu `url_verification` challenge echoed only after valid signature.
- **Three-way triage grounding**: `usage_inquiry` cites only real `.md` paths verified in repo/index; `feature_request` upserts into feature pool idempotently by `ticketId`; `suspected_bug` persists a root cause card with `rootCauseHash` and stops at `awaiting_gate1_approval` (never auto-fixes). LLM triage timeout/parse failure falls back to deterministic heuristic without throwing.
- **Gate 1 (Root Cause Gate)**:
  - Evaluated before any git command, worktree creation or AI generator callback runs.
  - Requires matching `rootCauseHash` integrity + local approval bound to exact `rootCauseHash` (stale approval invalid after card regeneration/edit), OR GitHub label `hitl:approved-fix` with non-bot `labelActor` and valid `labelAppliedAt >= card.createdAt`.
  - On GitHub Actions (stateless runners), card is persisted in an Issue comment HTML marker and restored via `github-context` (`fetchLatestRootCauseCardFromIssue`) **only** from trusted bot comments (`github-actions[bot]` or `DEFECT_TRIAGE_BOT_LOGIN`) that were never edited (`updated_at === created_at`), posted at or before `labelAppliedAt`, and whose `card.ticketId` strictly matches `buildGithubTicketId(repoFullName, issueNumber)` (comment & timeline APIs paginated — pagination limit exhaustion throws fail-closed). **Anti-smuggling rule (P0)**: `encodeCardComment` passes every interpolated text field through `sanitizeBotText` (full-width `<`/`>`, strips marker literal) and puts base64 card JSON only on line 1; `decodeCardFromCommentBody` accepts **exactly one** complete marker (`prefixCount === 1 && matches.length === 1`) that must equal trimmed line 1, with no `<!--`/`-->`/marker string anywhere in the remaining lines (smuggled second marker or off-first-line marker returns `null`); workflow bot replies (`usage_inquiry`, `feature_request`, summary comments) also pass `sanitizeBotText`. `github-context` and `fix` re-validate `candidateFiles`/fix scope paths against repo existence, containment and non-protected paths (`validateCardPathsForRepo`). Approval actor/timestamp comes from GitHub **timeline `labeled` audit** (rejects if later `unlabeled`), **plus live collaborator permission check** (`GET .../collaborators/{user}/permission` requires base permission in `write`/`maintain`/`admin`, `actor.type === 'User'` when present, never `read`/`triage`/bot). `isBotActor` does not reject mere `startsWith('bot')` (e.g. human `botan` is decided by `actor.type`/permission API). Re-running `triageTicket` with unchanged business content reuses the existing card `createdAt`/`rootCauseHash` and never downgrades an already-approved ticket status.
- **Sandbox credential & process isolation**:
  - All sandbox subprocesses run with `buildSandboxChildEnv` strict allowlist (`PATH`/`HOME`/`TMPDIR`/`LANG`/pnpm cache paths etc. — never `*_TOKEN`, `*_KEY`, `*SECRET*`, `NODE_OPTIONS`) and git hooks disabled (`core.hooksPath` + `-c core.hooksPath=/dev/null`); `runCommand` accepts optional external `AbortSignal` and kills residual process-group children on exit. Main-repo `git rev-parse HEAD`, tracked diff/status, `.git/config` and `.git/info/exclude` fingerprints are compared after child runs (tampering aborts the attempt without exporting a patch). `actions/checkout` uses `persist-credentials: false`; push token is passed only to the single `git push` process via env (`DEFECT_TRIAGE_PUSH_TOKEN` consumed by a `credential.https://github.com.helper` scoped to `test "$1" = get` with `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=/dev/null`), **never in `argv`**.
  - **Workflow two-job VM isolation** (`.github/workflows/defect-triage-hitl.yml`): third-party Actions (including `actions/download-artifact`) are pinned to real 40-char commit SHAs (with version comment); checkout `persist-credentials: false`. **Job 1 (`approved_fix_sandbox`)** has read-only permissions (`contents: read`, `issues: read` — never `contents: write`/`pull-requests: write`/`issues: write`), recovers card + Gate-1 timeline/collaborator permission, records `base_sha`, runs `cli.mjs fix` without `--allow-remote-pr` and with no `GITHUB_TOKEN`/`GH_TOKEN` in env, and uploads only minimal handoff artifact (`fix.patch` + `fix-handoff.json`). **Job 2 (`approved_fix_publish_pr`)** runs on a fresh clean VM with write permissions, checks out exact `base_sha`, downloads artifact outside `$GITHUB_WORKSPACE`, executes zero AI code or npm/pnpm scripts, re-validates `validateExportedPatch` (state-machine header parser: allowlist `100644`/`100755` modes only, rejects `0120000`/`120000`/`160000`, deletions/`+++ /dev/null`, renames/copies, binary patches, header `Subproject commit`, and unanchored unified diffs), applies patch and checks `git -c core.quotePath=false diff --cached --raw -z` (only `A`/`M` and `100644`/`100755`), pushes via scoped credential helper and calls `POST /pulls` with real `rootCauseHash`. Protected paths are case-insensitive and `path.posix.normalize`-normalized (reject raw `..` segments first), cover bare protected dir names, `.npmrc`, `.pnpmfile.cjs`, `pnpmfile.cjs`, `.gitmodules`, `.gitattributes`, `.gitignore`, `AGENTS.md`, `CLAUDE.md`, `prettier.config.*`, `.dev.vars*`, `.github/`, `policy/`, `migrations/`, `scripts/`, `functions/lib/authz/` (all), `tools/defect-triage/`, `.trellis/`, `.agent*/`, `.augment/`, `.claude/`, `.codex/`, `.defect-triage/`, `(vitest|eslint|vite|playwright)(.*).config.*` and **any path segment starting with `-`** (blocks `--config=...` CLI flag injection; test file args use validated `isTestFilePath` + `./` prefix). Gate 0 `triage.mjs` also strips protected paths from generated cards before publication.
  - Sandbox audit & baseline anchoring: `baseSha` is the full 40-char initial commit SHA; baseline restores use `git reset --hard <baseSha>`; `inspectWorktreeChanges` uses `git diff <baseSha>` and rejects any `git rev-parse HEAD` mismatch (`UNAUTHORIZED_HEAD_COMMIT`). A **second full audit** runs AFTER all test/gate commands and BEFORE `git add` (plus file-set equality check against first audit), `git add`/`commit`/`diff` exit codes are verified, and the exported patch is re-scanned for protected paths, deletions and non-empty content. Protected paths cover all `scripts/`, `test/setup/`, `test/helpers/`, and `*.{vitest,eslint,vite,playwright}.config.*` variants; `phase: 'test'` only allows `*.{test,spec}.*` files.
- **Sandbox isolation & anti-cheat**:
  - Worktrees live outside main repo (`os.tmpdir()` default via `mkdtempSync`); `git reset --hard` / `git clean` / `cleanup` helpers guard with both lexical and `realpath` containment so symlink paths into main repo are refused.
  - Red phase writes test files only; `runTests` on unfixed code MUST return non-zero exit (passing red test = fake reproduction, counted as failed attempt and never reaching fix generator).
  - Fix phase forbids modifying test files, protected dirs/files (`policy/**`, `migrations/**`, `.github/**`, `package.json`, lockfiles, `wrangler.toml`, `.env*`, `scripts/qa/**`, config files) and symlink escapes.
  - Real `git status` audit between patch and test run rejects protected-path changes (including renames), any tracked file deletion, and injected `.skip`/`.only` in both tracked diff and untracked files. Between fix attempts, restore clean baseline and rewrite the fixed red test files from memory so tests cannot drift across retries.
- **Circuit breaker & Gate 2**:
  - Retry cap `maxRetries` clamped `1..5` (default `3`). On exhaustion: remove worktree directory and delete local `fix/ai-defect-*` branch, save diagnostic report with verified `worktreeCleaned: true`, notify human (`notifyHuman`), never push/PR.
  - On green: commit sandbox branch locally (`git -c user.name=... commit`), export patch + PR body.
  - Remote push/PR disabled by default (`REMOTE_PR_DISABLED_BY_DEFAULT` → local `.patch` + `.body.md` exported and local branch cleaned). Requires BOTH `allowRemotePr === true` AND `DEFECT_TRIAGE_ENABLE_REMOTE_PR === '1'`, branch matching `^fix/ai-defect-[a-zA-Z0-9-]+$`, then push without `--force` and create PR via `POST /repos/{owner}/{repo}/pulls`. **Never** call `gh pr merge`, `/merge` (including URL-encoded variants), or auto-merge APIs.

- Tool lint & webhook dedup: `.github/workflows/ci-test.yml` runs `pnpm exec eslint tools` in addition to `pnpm lint` (root script omits `tools/`). Webhook dedup uses two-phase `beginDedup` / `commitDedup` / `abortDedup` on `StateStore` (under cross-process `wx` file locks): failed or timed-out handlers roll back the in-flight mark so upstream retries with the same signed body are processed again; idempotency keys derive from HMAC-verified body hash only (never unsigned `x-request-id` headers), and `withTimeout` aborts a shared `AbortSignal` passed to handlers.

### 4. Validation & Error Matrix

| Case | Expected outcome |
|---|---|
| Gate 1 called without approval / mismatched hash / bot actor / label before card | `{ outcome: 'blocked_gate1' }`, zero commands, zero worktrees, zero generator calls; CLI exit code `2` |
| Reproduction test passes on unfixed code (`exit 0`) | Red assertion failure recorded, fix generator never invoked in that round, fuses after `maxRetries` |
| Fix generator writes test file or `migrations/` | Blocked by phase validation; subsequent attempt resets worktree and rewrites original red tests |
| Patch deletes tracked file or adds `.skip` | Rejected by `inspectWorktreeChanges`, counted as failed attempt, never exported as success |
| `allowRemotePr: true` without `DEFECT_TRIAGE_ENABLE_REMOTE_PR: '1'` | No push/PR; local patch output |
| All green with double opt-in + injected push/PR callbacks | `outcome: 'pr_created'`, `autoMerged: false`, ticket status `awaiting_human_pr_merge` |

### 5. Good/Base/Bad Cases

- Good: temp fixture repo with buggy `sum(a,b)=a-b` → isolated worktree repro test fails red (`node --test` exit 1) → minimal `calc.mjs` patch turns green → local patch contains both test and source changes, worktree removed, local branch deleted, main repo still on `main` with `git status` clean.
- Base: Webhook receives same `x-github-delivery` twice → second returns `{ ok: true, duplicate: true }` without calling `onTicket` again.
- Bad: approving with `labelActor = 'github-actions[bot]'`, running `git worktree add` inside repo subfolder, using `exec('git ... ' + userInput)` with shell strings, or merging PR via `gh pr merge`.

### 6. Tests Required

- Run all tests in temporary `os.tmpdir()` directories/micro git repositories (`git init` + fixture commit) — never run `runDefectSandboxFix` against the developer's real working repo in tests.
- Cover: HMAC fail-closed + body limits + idempotency + adapters; triage 3 lanes + fake path filtering + AI fallback; card save→load JSON roundtrip approval integrity; symlink escape guards; real `git worktree` red-green pass; fake-red rejection; protected/test-mutation blocking; retry circuit-breaker cleanup (no leftover worktree or local branch); Gate 2 double opt-in and PR-only output; workflow YAML parsed by `js-yaml` plus `bash -n` on every `run` script.

### 7. Wrong vs Correct

#### Wrong

```js
// Hash mismatch after JSON roundtrip due to undefined fields; shell string execution; trusting trigger actor:
const h = hashWithUndefinedProps(card); // produces {"a":undefined} text
exec('git worktree add ' + worktreePath);
// Auto merge on CI green:
exec('gh pr merge --auto');
```

#### Correct

```js
// Skip undefined object props to match JSON.stringify roundtrip; argument-array spawn with shell:false:
const clean = Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
spawn('git', ['worktree', 'add', '-b', branchName, worktreePath, baseRef], { cwd: repoRoot, shell: false });
// Gate 2 creates pull request via POST /repos/{repo}/pulls only and never merges:
await createGithubPullRequestViaApi({ repoFullName, baseBranch, branchName, title, body, token });
```
