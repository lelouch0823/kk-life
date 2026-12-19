# 全仓 D1 读取性能优化实施摘要（2026-12-19）

本轮围绕只读审查发现的 P0 / P1 / P2 D1 读放大问题，在本地完成了迁移 `0128_`、三批次代码改造、单测补齐与全量回归门禁（**未执行远端迁移、部署或推送**）。

## 1. 数据库迁移与 Schema 同步
- 新增 [`migrations/0128_d1_read_performance_indexes.sql`](../../migrations/0128_d1_read_performance_indexes.sql) 并同步 [`scripts/init-database.sql`](../../scripts/init-database.sql)：
  - 幂等回填历史可空 `files.is_deleted`、`folders.is_deleted` 为 `0`；
  - 新增 19 条缺失复合/部分索引（覆盖 `products(updated_at DESC)`、`product_variants(status, image_id)`、`product_image_embeddings(content_hash, model_id, dimensions)`、`product_image_embeddings(status, is_primary DESC, updated_at ASC)`、`outbox_consumer_jobs(consumer_name, leased_until) WHERE status = 'processing'`、`customers(created_at DESC, id DESC)`、`customers(name, company)`、`categories(name)`、`orders(store_id)`、`spaces`、`files`/`folders` 回收站与 `storage_key` 覆盖排序、`stocktakes`、`outbox_replay_runs`、`oauth_authorization_codes`、`order_line_allocations`）；
  - 遵循 `0075` 冗余索引清理约定，未重复添加 `idx_salespersons_wechat_openid`。

## 2. 分批改造内容
- **Batch 1（边缘缓存与轻量高危修复）**
  - `functions/lib/hono/middleware/cache.js`：边缘 Cache API 副本由 `private, max-age=...` 改为 `public, max-age=...`（`cacheKey` 已编码 `__cg` 代际号与 `__ca` 主体作用域摘要；客户端响应仍为 `private, no-store, max-age=0`）。
  - `functions/repositories/ProductRepository.js` + `manage/products/export.js`：修复 `countResult?.total || 0` 空指针、增加 `_pinyinMatchInFlight` singleflight、支持 `skipCount: true` 跳过导出分页冗余 `COUNT(*)`。
  - `functions/services/SalesCatalogSnapshotService.js`：增加冷建 `inFlightBuild` singleflight 与 `getSnapshotImageRefs(snapshot)` 懒缓存集合。
  - `functions/ai/slot-resolvers.js`：`resolvePurchaseOrderOrderIdsSlot` 拆为 `UNION` 批量索引查询（门店过滤改用 `json_each(?)`），消除循环 `UPPER(order_no)` 全扫。
  - `functions/services/MemberService.js`：`_loadOrderCountsByUserIds` 改为先反查 `salespersons` 唯一索引再单表聚合 `orders`，消除跨表 `OR`；列表排序去除冗余 `COALESCE(u.is_owner, 0)`。
- **Batch 2（索引谓词、空间主图、盘点、Outbox 与回收站）**
  - `space-product-projection.js` + `SpaceRepository.js`：移除单条/列表空间对全表 `variant_images` 的 `MATERIALIZE JOIN`，改用按行标量子查询并清理 `is_deleted` 冗余空值分支。
  - `StocktakeRepository.js`：`COALESCE(il.occurred_at, il.created_at) > iw.counted_at` → `il.occurred_at > iw.counted_at`。
  - `DomainOutboxDispatchService.js`：`claimJobs` 改为 3 分支 `UNION ALL`，分别命中 `idx_outbox_consumer_jobs_claim` 与 `idx_outbox_consumer_jobs_processing_lease`。
  - `gallery/[token].js`、`space/[token].js`、`manage/files.js`、`FileRepository.js`、`FolderRepository.js`：统一 `is_deleted = 0`；回收站改用 `resolveFolderPathsByIds` 两步轻查（`trash-paths-cte.js`）；`deleteTrashedRecursiveReturning` 对 `descendant_folders` 加 `AS MATERIALIZED`；目录列表计数改为局部标量子查询。
- **Batch 3（重型模块结构性降本）**
  - `FileDeliveryService.js`：64 位 SHA-256 优先查 `storage_key`；销售端图片鉴权拆分为 Tier 0~4 分层短路（本人上传 → KV 快照主图快路 → 纯索引点查 → 空间授权 → `products.images` 兜底 + 请求内复用），严守 `salespersons` + `sales_sessions` 先验红线。
  - `VisualSearchService.js` + `r2-index-store.js` + `visual-index-consumer.js`：`prune` 改 `WITH valid_sellable_files AS MATERIALIZED`；`syncPendingBatch` 在已确定需发布时跳过冗余 `getPublishableSummary`；`publishSnapshotFromReadyEmbeddings` 对 `rows.length === 0` 返回 `null` 避免发布空快照；叠加 `pp.is_boutique_vm = 0` 与 `product_categories` 强一致非卖品排除。
  - `CategoryRepository.js` + `manage/products/index.js` + `manage/stores.js`：`direct_links AS MATERIALIZED`、分类查环抽为单次 `_loadAncestorChain` 递归 SQL、`/manage/products/suggest` 接入双代际分类树缓存与上游款号前缀优先、门店规格检索去除 `COALESCE`。
  - `order-amount-sql.js` + `ProfitRepository.js` + `PaymentRepository.js` + `GoodsOverviewRepository.js` + `OrderStatsRepository.js`：预聚合 `line_returns` CTE 替代逐行 `order_returns` 标量子查询；`target_lines` / `filtered_orders` / `filtered_lines` / `active_demand` 加 `AS MATERIALIZED` 下推过滤；`getSalesFullStats` 合并 3 条计数为 1 条。
  - `SearchRepository.js`、`order/queries.js`、`SalesCatalogPolicy.js`：上游码改集合 `IN (...)`、`orders` 搜索改 `o.customer_id IN (...)`、移除 `isProductInNonSellableCategory` 多余 `product_categories` 兜底。

## 3. 验证结果
- **`EXPLAIN QUERY PLAN` 实测**（基于更新后 `scripts/init-database.sql`）：
  - `loadFileRecord`（SHA-256）：命中 `idx_files_storage_key_active_order` 覆盖索引
  - `FileDeliveryService` 变体图：命中 `idx_product_variants_status_image` 覆盖索引
  - `SpaceRepository` 单条空间：消除全表 `MATERIALIZE variant_images`，改为按 `variant_id` 索引点查
  - `StocktakeRepository`：命中 `idx_inventory_ledger_variant_occurred_at (variant_id=? AND occurred_at>?)`
  - `DomainOutboxDispatchService.claimJobs`：3 分支分别命中 `idx_outbox_consumer_jobs_claim` 与 `idx_outbox_consumer_jobs_processing_lease`
  - `VisualSearchService` `content_hash` 查重：命中 `idx_pie_content_hash_model_ready`；`prune` 消除逐行相关子查询
  - `slot-resolvers` `UNION`：命中 `sqlite_autoindex_orders_1 (id=?)` 与 `sqlite_autoindex_orders_2 (order_no=?)`
  - `MemberService` 订单计数：命中 `idx_orders_salesperson_created`
  - `files` 目录列表 / 回收站 / 商品 `updated_at` / 客户默认排序：分别命中 `idx_files_folder_deleted_created`、`idx_files_deleted_at_active`、`idx_products_updated_at`、`idx_customers_created_id`
  - `ProfitRepository`：`target_lines` 物化 + `line_returns` 预聚合替代逐行标量子查询
- **门禁与测试**：
  - `pnpm db:migrations:check-prefix`：通过
  - `pnpm qa:check-db-guardrails`：425 JS / 130 迁移，0 违规
  - `pnpm qa:check-audit-route-coverage`：51 文件，通过
  - `node --no-experimental-strip-types --input-type=module -e "import('./functions/lib/hono/app.js')"`：通过
  - `npx tsc --noEmit -p tsconfig.backend.json`：通过
  - `pnpm lint`：0 errors（13 个既有 warnings）
  - `pnpm test:unit:run`：**812 passed | 27 skipped (839)**，**4,442 passed | 88 skipped (4,530)**，0 失败（含 `0001..0128` 迁移与 `scripts/init-database.sql` 一致性测试）

## 4. 后续上线提示（需用户确认）
- 先对远端数据库执行 `0128_d1_read_performance_indexes.sql`（如 `pnpm db:migrate:prod`），再部署代码（确保 `is_deleted = 0` 回填与新索引先行就绪）；部署后建议用登录态请求复测一次挂了 `withCache` 的接口响应头 `X-Cache` 是否正常出现 `MISS → HIT`。
