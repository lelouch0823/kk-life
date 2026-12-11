# kk-life 数据库编码审查全量修复计划

> **日期**：2026-12-12  
> **状态**：待确认执行  
> **范围**：全量修复数据库审查实证确认的 **P0（11 项）+ P1（28 项）+ P2（12 组）** 缺陷，补齐真实 `node:sqlite` 契约测试与静态门禁。  
> **技术栈**：Cloudflare Pages Functions (Hono ESM `.js`) + Cloudflare D1 (SQLite) + R2 + KV + Vitest + `node:sqlite`。

---

## 一、前置约束与关键技术决策

1. **工作区未提交改动保护**：当前工作区已有 9 个未提交文件（含 `functions/lib/hono/_shared/route-helpers.js`、`domain-outbox.js`、`errorHandler.js`、`salespersons.js` 等），执行过程中严禁覆盖或回滚，涉及重叠文件必须增量修改。
2. **P0-1（退货取消 `inventory_events.event_type` 约束）**：因 `order_line_allocations.inventory_event_id` 引用 `inventory_events(id)`，严禁 `DROP TABLE inventory_events`。采用业务写入侧改用已有枚举 `'inventory_adjusted_reversal'`（`metadata.action = 'return_cancel'` 保留完整语义）+ 收窄 `isInventoryConstraintError` 仅匹配 `inventory_balances` 约束。
3. **P2-1（`0109` 规范化码唯一索引）**：为防存量生产库存在大小写/空格重复或多主码阻塞远端迁移，`0115` 先建非唯一索引 `idx_vuc_system_code_norm_active` 并强化应用层唯一校验，附带只读冲突巡检 SQL 待生产核查零冲突后再加唯一索引；`idx_folders_parent_name`（放宽为 `WHERE is_deleted = 0`）与 `idx_visual_search_snapshots_single_active`（先收敛旧激活态）直接纳入 `0115`。
4. **D1 迁移分离红线**：非幂等 `ALTER TABLE`（`0114`）、幂等索引/视图/新表（`0115`）、触发器重建优化（`0116`）、FTS5 重建（`0117`）严格拆分 4 份独立迁移文件。
5. **远端边界**：全部代码修复、测试与 `pnpm db:migrate:local` 仅在本地执行验收；严禁未经确认执行远端迁移或部署。

---

## 二、分波并行拓扑（零文件碰撞）

- **Wave 0（串行前置，`migrator-infra`）**：迁移 `0114`–`0117` + 同步 `scripts/init-database.sql` / `functions/types/entities.ts` + 加固 `functions/lib/db/*` 与 `fts.js` + 搭建 `test/helpers/real-sqlite-d1.js`。
- **Wave 1（并行，`fix-order-inv`）**：订单、履约、采购、库存账本、盘点、收付款与利润域（P0-1, P0-4, P0-5, P0-6, P0-7；P1-6~13, P1-16, P1-26；P2-7, P2-11）。
- **Wave 2（并行，`fix-catalog-platform`）**：商品、变体、上游码、类目、维度、视觉搜图、缓存消费者、幂等、Outbox 重放、ERP/Webhook、客户、通知、统计与 AI 遥测（P0-8, P0-9, P0-10；P1-4, P1-5, P1-14~16, P1-21~24；P2-6~10）。
- **Wave 3（并行，`fix-files-auth`）**：OAuth、`/file/:id` CAS、文件/目录/空间/相册、CAS 延迟 GC、审计序列化、登出与用户吊销、边缘分享路由（P0-2, P0-3；P1-1~3, P1-16~20, P1-23；P2-7, P2-12）。
- **Wave 4（并行，`fix-ops-cron`）**：重写 `scripts/restore.js`、加固 `backup-utils.js`、`cron/{outbox,reminders,reconcile}.js`、`d1-safe-migrate.mjs`、`check-migration-prefixes.mjs`、`import-lali-db.mjs`、`backfill-*.mjs`、`reconcile_balances.js`、`bootstrap-production-catalog.mjs`（P0-11；P1-16, P1-22, P1-26~28；P2-5）。
- **Wave 5（总验收，`verifier`）**：真实 `node:sqlite` 契约测试套件（`test/database-real-sqlite-contracts.test.js`）、静态门禁（`scripts/qa/check-db-coding-guardrails.mjs`）及全量门禁验收。

---

## 三、分任务详细清单

### Wave 0：Schema 迁移、DB 基础库与真实 SQLite 夹具
1. **`migrations/0114_oauth_tokens_revoked_at_and_blobs_gc.sql`**：`oauth_tokens.revoked_at INTEGER`、`blobs.gc_eligible_at INTEGER`。
2. **`migrations/0115_database_audit_indexes_and_views.sql`**：
   - 新增：`idx_files_storage_key_deleted`、重建 `idx_orders_sales_list_sort`（补最左列 `salesperson_id`）、重建 `idx_folders_parent_name`（`WHERE is_deleted = 0`）、`outbox_consumer_jobs` 4 个索引、`ai_request_{spans,traces}(created_at)`、`webhook_logs(event_id)`、`audit_logs(action)`、`salespersons(phone/name, is_active)`、`sales_sessions(revoked_at)`、`blobs(gc_eligible_at)`、6 个缺失外键索引、`idx_visual_search_snapshots_single_active`、`idx_vuc_system_code_norm_active`。
   - 清理：16 个实证冗余前缀索引。
   - 视图与新表：重建 `customer_order_stats`（补 `o.archived_at IS NULL`）；新建 `email_delivery_logs`。
3. **`migrations/0116_database_audit_triggers.sql`**：重建 `0038` `trg_orders_variant_binding_{insert,update}`；重建 `0039` 5 个 `variant_images` 触发器改 `unixepoch()*1000`；优化 `0072` 触发器补 `OF <cols>` 与 `ON CONFLICT DO UPDATE`；新增 `trg_payments_type_amount_sign_{insert,update}` 与 `trg_visual_search_quota_scope_{insert,update}`。
4. **`migrations/0117_rebuild_files_fts.sql`**：`INSERT INTO files_fts(files_fts) VALUES('rebuild');`。
5. **基线同步**：同步 `scripts/init-database.sql`（含 `sys_root`/`sys_products` 种子行与头部统计）和 `functions/types/entities.ts`。
6. **DB 基础库加固**：修复 `trash-paths-cte.js`（排除 `id != 'root'` + `depth < 64`）、`batch.js`（防 `NaN` 死循环与钳制 `<= 100`）、`query.js`（拦截 `bindings.length > 100`）、`errors.js`（边界正则与统一错误分类函数）、`fts.js`（完整符号转义与仅大写运算符），移除零引用死代码 `inventory-sql.js`。
7. **真实 SQLite 夹具**：新建 `test/helpers/real-sqlite-d1.js`，重放全量 `migrations/` 并开启 `foreign_keys = ON` 与严格 SQL 检查。

### Wave 1：核心交易域（`fix-order-inv`）
- **履约与库存**：`cancelReturn` 改用 `'inventory_adjusted_reversal'` + 收窄 `isInventoryConstraintError`；`unshipLine` SQL 下沉退货量与 `delivery_status` 守卫；`reserveLine` 统一容量作用域；`returnLine`/`cancelReturn` 单 SQL 实时重算 `delivery_status`；`queryDerivedDeliveryStatus` 补 `order_id` 下推；`inventory-write-statements.js` 补 `COALESCE`；`OrderLineAllocationRepository` 补 `AND status = 'active'`。
- **采购与成本分摊**：`CostAllocationService` 补 `COALESCE(cost_price, 0)` 与 `COALESCE(stock_quantity, 0)`、修复 >50 变体分摊与去内存缓存；`POST /purchase-orders` 消除幻影建单并加固 `resume`、`POST /` 与 `POST /:id/items` 补 `pre_order` 锁；`PurchaseOrderRepository` 下沉 `updateStatusIfCurrent` 与 `update` 乐观锁；`ReceiptReversalService` 补 `normalizeInventoryWriteError` 与 `shipped_qty` 校验；4 处 `malformed json` 统一映 409；`purchase-order-queries` 全部下推 `po_id` 并补 `json_valid`；`receipts.js` 改轻量查；`purchase-order-numbering` 改范围查；修复 `ShortageClosure`、`purchase-order-item-validation`、锁释放容错与 `purchase-order-item-mutations`。
- **订单、需求、收付款、盘点与利润**：`logistics.js` 单 batch 同步 `order_payloads`；`fulfilled` 流转下沉全量发货守卫与行乐观锁；`DemandService` 强退 `pending` 释放预留；销售端 `DELETE /:id` 下沉 `expectedCurrentStatus = 'pending'` 并走多行需求同步；`OrderCreationService` 修复 `partialResult.demandSyncedVariants`、`archiveFiles` 分块/过滤并在 `order-utils.js` 复用；`PaymentRepository` 补 `ROUND(..., 2)` 与 `archived_at IS NULL`；`StocktakeRepository` 下沉 `adjusted_at IS NULL`/租约守卫与失败块投影刷新；`updateComposite` 补状态/履约守卫、`unit_price` 同步与单 batch `expectedUpdatedAt`；补齐全部 `is_deleted = 0`/`archived_at IS NULL`；下推 `Profit`/`Payment`/`orders/list` 聚合、修正 `summary-projection` `OR` 优先级、`hydrateEditableLines` 批量化，并收口 `markDelivered`/`deleteWithRelations`/`updateFiles`/`VariantSnapshotProjectionRefreshService` 等 P2。

### Wave 2：商品目录与平台域（`fix-catalog-platform`）
- **缓存/视觉/上游码/类目/商品/维度**：`_cache-helpers.js` 4 处 `IN` 分块或 `json_each`；`VisualSearchService` 全集合过滤改 `json_each` 并补多对多非卖品隔离；`VariantUpstreamCodeRepository` 先全删再按变体原子组写入并校验 `item.id`；`CategoryRepository` 单 batch / 增量 diff 替换关联、下推聚合、`parentId: ''` 归一；`product-catalog` 修复回滚孤儿事件/临时变体/上游码、维度先归档后激活、`mergeKeepByDimensionRemoval` 全量签名去重；`VariantImageRepository` 与 `ProductDimensionRepository` 并发/JSON 路径/原子化；`PriceRuleRepository` 改 `RETURNING *`；`ProductRepository` `json_each` + `pv.options_values` + `batch` 失败刷投影 + `variant-matching` 修复；`SearchRepository` FTS 降级与归档过滤；`visual-index-consumer` 兼容 `product_ids` 与消 N+1；`DELETE /products/:id` 幂等全链路入 `try/catch`。
- **幂等/Outbox/ERP/Webhook/客户/通知/统计/AI**：`CommandIdempotencyRepository` 单条带指纹原子超时接管；`OutboxReplayService` 原子租约认领 + `email-consumer` 查重表防重发；`ErpSyncRepository` AES-GCM 加密凭据、递归脱敏、`entity_id` 与 `ON CONFLICT`、`ErpSyncService` 预加载映射；`manage/webhooks.js` 修复 `maskWebhookSecret` 与 cancel 流；`NotificationRepository` 补 `receiver='admin'` 与复合游标；`CustomerRepository` FTS+LIKE 联合检索；`manage/customers.js` `""`→`''` 与标签单一真源；统计仓储全补 `is_deleted = 0`；`audit-logs` 复用仓储；`telemetry-writer` 分块与独立容错。

### Wave 3：文件/CAS、空间、认证与边缘路由（`fix-files-auth`）
- `OAuthRepository` 适配 `revoked_at` 与新增 `revokeAllForUser`；
- `/file/:id` 精确按 `id`/`storage_key` + `is_deleted = 0` 鉴权并覆盖空间封面；
- `FolderRepository` 安全列投影 + `manage/trash.js` 白名单 DTO 根治 `folders.password` 泄露；
- `audit-helpers.js` 消除双重 JSON 序列化；
- `/v1/auth/logout` 校验会话+`token_version` CAS；`v1/users.js` 删改用户同 batch 吊销 OAuth、补分页与 409 映射；`auth.js` 生产 KV 异常 fail-closed；
- 文件夹软删级联子树、`FileRepository`/`manage/files.js` 全补 `is_deleted = 0`、清理幻影/CAS 危险白名单列；
- `blob-utils.js` 落地 `gc_eligible_at` 延迟 GC；`trash.js` 清理循环逐条 `try/catch`、消除镜像 2N 往返、`/restore` 改 `is_deleted = 1` + 批量 `RETURNING`；
- `folder-utils.js` 修复 `ensureFolder` 与 `moveFilesToFolder` 90 分块；
- `validation.js` 批校验分块 + `product_projection` + JSON 解析 + 批量维度；
- `manage/upload.js` & `SpaceRepository` 修复 `space_files` 主键/`OR IGNORE`、`updateSharedSalespersons` 原子/diff、`findById` 封面 JOIN 与列表 `LIMIT`；
- `route-helpers.js`（基于当前工作区增量修改）`getSalespersonAccessTokens` 90 分块与日志；
- `gallery`/`space` 公开路由限流前置、过期下推与 500 脱敏；递归 CTE 深度防护与遗留封装加固。

### Wave 4：灾备、备份、Cron 与运维脚本（`fix-ops-cron`）
- 彻底重写 `scripts/restore.js`（动态拓扑排序 + 自引用排序 + `--clear-first` 自动重放 `init-database.sql` + 遇错非 0 + `execFileSync('pnpm', ...)` + BLOB 还原 + 4 FTS5 `rebuild`）；
- `backup-utils.js` BLOB base64 包装、按 1000 批量删 R2、排除 `d1_migrations`、消除 `rowid > 0` 假设；
- `cron/outbox.js` 限量 500 索引化清理 + 延迟 GC 清理 `blobs` + 移出请求热路径；
- `cron/reminders.js` 租约锁 + `ON CONFLICT DO NOTHING` + 硬上限；`cron/reconcile.js` 与 `reconcile_balances.js` 补全上限与并集对账；
- `d1-safe-migrate.mjs` 禁 fallback 自动重试与透传 `env`；`check-migration-prefixes.mjs` 拒绝无前缀 `.sql`；
- 4 份 `backfill-*.mjs`、`import-lali-db.mjs`、`bootstrap-production-catalog.mjs` 全面加固。

### Wave 5：防复发护栏与总验收（`verifier`）
1. 新增真实 `node:sqlite` 契约回归测试套件 `test/database-real-sqlite-contracts.test.js`（覆盖全部 11 项 P0 与关键 P1）。
2. 新增静态 DB 编码护栏门禁 `scripts/qa/check-db-coding-guardrails.mjs` 并接入 `package.json`。
3. 运行全量门禁矩阵：`pnpm lint`、`npx tsc --noEmit -p tsconfig.backend.json`、`pnpm db:migrations:check-prefix`、`pnpm qa:check-db-guardrails`、`pnpm qa:check-audit-route-coverage`、`pnpm test:audit`、纯 ESM 导入校验、`pnpm test:unit:run`、`pnpm db:migrate:local`。
