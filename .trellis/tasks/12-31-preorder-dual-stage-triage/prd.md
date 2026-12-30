# 子任务 1：预订单「双阶段智能预审」（preorder-dual-stage-triage）

> 父任务：`12-31-supply-chain-ai-highlights`（方案已由用户确认，按 `1 → 2 → 3` 顺序先交付本任务）。

## 1. 目标与范围

- **阶段一（确定性规则前置校验，零大模型，软预警不阻断下单）**：统一 `PreorderRuleCheckService`，输出跨店可调拨现货、MOQ/步长/箱规、交期红线三项硬检查，同时供销售提报实时预览与管理端审核复核使用。
- **阶段二（无标客户图文预订单 Outbox 异步视觉归并，Fail-Closed）**：建单同一原子 D1 Batch 写入待审结果占位行 + `preorder_visual_triage_requested` 领域事件及 `outbox_consumer_jobs`；异步消费者 `preorderVisualTriage` 复用 `VisualSearchService`（SHA-256 Content Hash KV 缓存 + R2 Int8 余弦检索 + 配额硬熔断），聚合四条采购线索并按高/中/低三档落库，人工确认后原子回写 SKU/变体并重算需求。

## 2. 已核实的仓库基座事实（实现必须遵守）

- 最新迁移前缀为 `0131_backfill_order_files_from_bound_images.sql`，新迁移必须为 `migrations/0132_preorder_visual_triage_results.sql`。
- `purchase_orders` **无 `supplier` 列**；历史采购价在 `purchase_order_items.unit_cost`（结合 `purchase_orders.status` / `completed_at`），供应商主数据在 `variant_upstream_codes`（`supplier_name`、`supplier_code`、`purchase_price`、`currency`、`is_primary`、`status`）。
- `purchase-order-links.js` 已提供 `getLastPurchasePricesByVariant({ db, variantIds })`（已完成采购单 `completed` 且 `received_qty > 0` 的最近价）。
- `product_variants` 已有 `moq`、`pack_size`、`order_step`、`cost_price`、`suggested_purchase_price`；共享约束工具 `shared/utils/purchase-order-constraints.js` 提供 `validateOrderQuantity(quantity, { moq, orderStep, packSize })` 与 `getSuggestedOrderQuantity`。
- 跨店现货可见性：`StoreInventoryService.resolveVisibleStoreInventory(variantIds, { scope, viewerStoreIds, activeStoreId })` 返回每个变体的 `visibilityMode`（`off` / `availability_only` / `exact_quantity`），已处理锚点门店 `is_active`、`allow_cross_store_inventory_view` 及全局 `inventory.cross_store_visibility_mode`；候选门店须额外满足 `is_active = 1 AND has_local_inventory = 1 AND share_inventory_to_peers = 1` 且排除当前下单门店。
- `VisualSearchService.searchByImage({ imageBytes, filters, limit })` 返回 `{ matches: [{ productRow, visualMatch: { similarity, tier, matchedFileId } }], meta }`（候选粒度为**商品**，已内置非卖品隔离与 `product_projection.active_variant_count > 0` 过滤）；消费侧需再为每个候选商品选定活跃变体（优先匹配订单行 `color`/`size` 规格，否则首个 `active` 变体）。
- 权限与数据作用域（`policy/authz.rego`、`data-scope.js`）：
  - `buyer` 默认仅持 `products:manage` / `products:read`，`canViewCost = true`，默认**无** `orders:read` / `orders:manage`（除非 Owner 直授 `orders:read`）。
  - `store_manager` 持 `orders:read` / `orders:manage`（门店作用域），但 `canViewCost = false`；`viewer` `canViewCost = false`。
  - 因此：**阶段二结果（含历史底价与供应商）的所有读取与写入口**必须同时满足「`scope.canViewCost === true` 或 OPA `checkPermission(c, user, 'products:manage')`」，且通过行级门店作用域校验；`store_manager` / `viewer` 只见阶段一规则复核，绝不下发阶段二成本/供应商线索。**销售端所有接口 DTO 零成本、零供应商字段。**
- 订单行与头表同步：`order_lines.variant_id` 可空（手工/无标行）；`trg_orders_variant_binding_update` 要求 `orders.variant_id` 非空时 `orders.product_id` 必填且归属一致；多行订单头表 `product_id` / `variant_id` 约定为 `NULL`。
- 库存单一写入者：`inventory_balances.reserved` 只能由 `DemandService.buildSyncStatements` 生成的语句修改，严禁手写 `reserved` 更新；`order_line_reservations` 与台账事件由 `buildNetReservationDeltaStatements` 统一产出。

## 3. 数据库设计（`0132_` 迁移 + `scripts/init-database.sql` + `functions/types/entities.ts` 三同步）

表 `preorder_visual_triage_results`：
- `id TEXT PRIMARY KEY`
- `order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE`
- `order_line_id TEXT NOT NULL REFERENCES order_lines(id) ON DELETE CASCADE`
- `image_file_id TEXT REFERENCES files(id) ON DELETE SET NULL`
- `content_hash TEXT NOT NULL DEFAULT ''`
- `confidence_tier TEXT NOT NULL DEFAULT 'low' CHECK (confidence_tier IN ('high', 'medium', 'low'))`
- `recommended_action TEXT NOT NULL DEFAULT 'new_sourcing' CHECK (recommended_action IN ('link_history', 'compare_candidates', 'new_sourcing'))`
- `top_score REAL NOT NULL DEFAULT 0`
- `candidates_json TEXT NOT NULL DEFAULT '[]'`
- `clues_json TEXT NOT NULL DEFAULT '{}'`
- `status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'linked', 'sourcing_confirmed'))`
- `trigger_event_id TEXT`
- `run_seq INTEGER NOT NULL DEFAULT 1`
- `attempt_count INTEGER NOT NULL DEFAULT 0`
- `error_message TEXT`
- `reviewed_by TEXT`
- `reviewed_at INTEGER`
- `review_note TEXT`
- `resolved_product_id TEXT REFERENCES products(id) ON DELETE SET NULL`
- `resolved_variant_id TEXT REFERENCES product_variants(id) ON DELETE SET NULL`
- `created_at INTEGER NOT NULL`
- `updated_at INTEGER NOT NULL`
- `UNIQUE (order_id, order_line_id)`

显式索引（迁移与 `init-database.sql` 完全一致）：
- `CREATE INDEX IF NOT EXISTS idx_preorder_visual_triage_order ON preorder_visual_triage_results(order_id, status)`
- `CREATE INDEX IF NOT EXISTS idx_preorder_visual_triage_status_created ON preorder_visual_triage_results(status, created_at DESC)`
- `CREATE INDEX IF NOT EXISTS idx_preorder_visual_triage_content_hash ON preorder_visual_triage_results(content_hash)`

`entities.ts`：新增 `PreorderVisualTriageResultRow`（列名 snake_case、非空约束严格对齐 `notnull`/`pk`，禁止 `?` 可选字段）并登记至 `DatabaseTableRowMap`。

## 4. 阶段一规则契约（`PreorderRuleCheckService`）

- 纯函数与 D1 读取分层；不修改任何库存/订单状态。
- 变体约束、默认前置期配置（`SystemSettings` 键 `procurement.default_lead_time_days`，缺省 `7` 天；商品 `specifications` JSON 支持 `lead_time_days` / `leadTimeDays` 覆盖）从数据库实时读取，绝不信任前端传入的 MOQ/前置期数值。
- **① 跨店可调拨现货（`transfer`）**：
  - `status`: `'available' | 'none' | 'not_visible' | 'not_applicable'`；`visibilityMode`: `'off' | 'availability_only' | 'exact_quantity'`；`peerStoreCount`、`totalAvailableQty`（`availability_only` 时为 `null`，防泄露精确件数）、`stores`（`{ storeId, storeName, storeCode, inStock, onHand }`，`onHand` 在 `availability_only` 时为 `null`，列表最多 10 家按 `on_hand DESC`）。
  - 非全局查看者遵循 `resolveVisibleStoreInventory` 的 `visibilityMode`（`off` 时不返回任何他店信息）；候选店排除当前下单门店（若下单门店为空则排除 `viewerStoreIds`）。
- **② MOQ/步长/箱规（`quantityRule`）**：
  - `status`: `'ok' | 'warning' | 'skipped'`（未绑定变体为 `skipped`），字段 `applicable`、`valid`、`moq`、`orderStep`、`packSize`、`requestedQuantity`、`suggestedQuantity`、`reasonCode`（`OK` / `MOQ_STEP_PACK_MISMATCH` / `UNBOUND_LINE` / `VARIANT_NOT_FOUND`）、`message`。复用 `validateOrderQuantity`。
- **③ 交期红线（`deadline`）**：
  - 按中国时区（UTC+8）自然日计算 `remainingDays`（截止日减当日天数，已过期为负数）。
  - `remainingDays === null` → `'unknown'`；`remainingDays < leadTimeDays` → `'redline'`（其中 `< 0` 的 `reasonCode = DEADLINE_PASSED`，其余 `INSUFFICIENT_LEAD_TIME`）；`remainingDays < leadTimeDays + ceil(leadTimeDays * 0.5)` → `'warning'`（`TIGHT_LEAD_TIME`）；其余 `'ok'`（`OK`）。
- 汇总 `summary`：`totalLines`、`checkedLines`、`warningCount`（含 warning 与 redline，不含 unknown/skipped）、`redlineCount`、`transferableLineCount`、`moqWarningCount`、`deadlineWarningCount`、`maxSeverity`（`'ok' | 'warning' | 'redline'`）、`hasWarnings`。
- 已取消订单行（`displayStatus === 'cancelled'`）参与列表返回但三项检查标记跳过且不计入 warning 统计。

## 5. 阶段二视觉归并与 Fail-Closed 契约

- **置信度分档**（可用环境变量 `PREORDER_TRIAGE_HIGH_SCORE` / `PREORDER_TRIAGE_MEDIUM_SCORE` 覆盖，默认 `0.85` / `0.65`，非法配置回退默认）：
  - `topScore >= 0.85` → `confidenceTier = 'high'`，`recommendedAction = 'link_history'`
  - `0.65 <= topScore < 0.85` → `'medium'`，`'compare_candidates'`
  - `topScore < 0.65` 或无匹配/降级 → `'low'`，`'new_sourcing'`
  - 无论哪一档都**绝不自动绑定订单**，`status` 落 `'ready'` 等人工决策。
- **触发条件**：建单（销售 `SalesOrderApplicationService.prepareCreateBatch` 与管理 `OrderCommandService.prepareManagedOrderCreateBatch`）时，`normalizedLines` 中存在 `variantId` 为空的行且该行具备图片文件 ID（行 `mainImageId` 或整单 `mainImageId` / `fileIds` 回退、非 http 外链）。在**同一 `statements` 数组（同一 `db.batch`）**内插入 `status='pending'`、`run_seq=1` 的结果占位行（`UNIQUE(order_id, order_line_id)` 冲突忽略）和 `preorder_visual_triage_requested` Outbox 事件 + 消费者任务；结果行 + Outbox 语句总数必须裁剪到不超过剩余 `D1_MAX_BATCH_SIZE` 预算（上限最多取前 5 条无标图片行），绝不因预审附加语句挤爆建单批次。
- **消费者 `preorderVisualTriage`**（`DomainOutboxConsumers` Stage 3，`leaseMs: 60_000`，`claimBatchSize: 5`，`replayable: true`，`enabled: true`）：
  - 目录登记：`DOMAIN_EVENT_CATALOG.preorder_visual_triage_requested = { version: 1, consumers: ['preorderVisualTriage'] }`。
  - 只处理 `status = 'pending'` 的结果行；消费成功回写时带 `WHERE id = ? AND status = 'pending' AND run_seq = ?` 守卫（若期间已被人工确认或手动重跑则静默跳过，不覆盖人工结论、不抛死信）。
  - 图片读取：`files`（`is_deleted = 0`）→ `env.R2_BUCKET.get(storage_key)`，先查 `size` 超过 `maxImageBytes` 取消 `body` 并走降级。
  - 降级 Fail-Closed：图片缺失/非 JPEG·PNG·WebP 魔数/超体积/索引未就绪/Provider 未配置/配额熔断/模型调用报错时，**在消费内部捕获并落 `status = 'ready'`、`confidenceTier = 'low'`、`recommendedAction = 'new_sourcing'`、`topScore = 0`、`candidates = []`、`errorMessage` 写入脱敏原因码**（如 `R2_OBJECT_MISSING`、`IMAGE_INVALID_OR_TOO_LARGE`、`VISUAL_SEARCH_INDEX_NOT_READY`、`VISUAL_SEARCH_QUOTA_EXCEEDED` 等），任务正常标记 published，不污染死信队列；**仅 D1 持久化自身的异常向外抛出交由 Outbox 重试**。
  - 四个采购线索（按候选商品推荐变体批量聚合，严禁 N+1 全表扫描，`json_each(?)` 或 ≤90 分块）：
    1. `purchase`：`lastPurchasePrice`（复用 `getLastPurchasePricesByVariant`）、`minPurchasePrice`（非取消 PO 最低 `unit_cost`）、`currency`、`supplierName`/`supplierCode`/`upstreamPurchasePrice`（`variant_upstream_codes` 启用且主数据优先）；
    2. `inventory`：`globalOnHand`、`globalReserved`、`globalAvailable`（`inventory_balances` 回退 `stock_quantity`）与 `peerStoreStock`（排除本单门店的共享门店现货合计）；
    3. `merge`：其他未归档、`status IN ('pending','confirmed')`、行 `display_status IN ('unprocured','partially_procured')` 且未采购余量 > 0 的预订单中同推荐 `variantId` 的订单数/跨门店数/未采总量与前 5 条样本（排除当前订单与当前行），并合并 `clues_json.sameImageOrders`（同 `content_hash` 的其他活跃预订单）；
    4. 每条候选含 `variants` 列表（最多 10 个活跃变体及 MOQ/步长/箱规）供采购前端切换具体尺码后确认。
- **人工确认原子回写（`confirmLink`）**：
  - 前置校验：结果行存在且 `status = 'ready'`（若已是 `linked` 且目标变体一致可幂等返回成功，否则 409）；订单未归档；目标订单行 `variant_id IS NULL`、`procured_qty = 0`、`received_qty = 0`、`shipped_qty = 0`、非 `cancelled`；目标 `variantId` 存在、`status = 'active'` 且属于目标 `productId`（若传 `productId`）。
  - 同一原子 Batch 语句（全部受 `assertSingleBatchAtomicity` / ≤100 约束）：
    1. CAS 更新 `preorder_visual_triage_results`：`status = 'linked'`、写 `resolved_product_id`、`resolved_variant_id`、`reviewed_by/at`、`review_note`，`WHERE id = ? AND status = 'ready'` + `buildPreviousWriteAssertionStatement(db)`；
    2. CAS 更新 `order_lines`：`product_id`、`variant_id`、`snapshot_sku = COALESCE(NULLIF(snapshot_sku, ''), ?)`、`unit_price = COALESCE(unit_price, (SELECT price FROM product_variants WHERE id = ?))`（若 `unit_price` 为空才回填变体售价；保留非空手工报价？注意 `unit_price` 回填规则：`order_lines.unit_price` 创建时已有回退 `pv.price`，已非空则不动），`WHERE id = ? AND order_id = ? AND variant_id IS NULL` + `buildPreviousWriteAssertionStatement(db)`；
    3. 需求重算：`buildOrderDemandSyncTransitionsByLines`（`previousStatus = nextStatus = order.status`，对比回写前后 `order_lines` 集合）→ `DemandService.buildSyncStatements`（仅当订单状态属于 `ORDER_RESERVATION_ACTIVE_STATUSES` 时产生预留净增；`pending` 状态自动不产生预留，符合既有状态机契约）；
    4. 头表 `orders` 同步：单行订单写 `product_id`、`variant_id`、`summary_sku`（校验触发器满足），多行订单头表保持 `product_id = NULL, variant_id = NULL`，统一刷新 `summary_sku`（多行按既有规则）、`updated_at`，`WHERE id = ? AND archived_at IS NULL` + 断言；同步 `order_payloads` 无需变更（`current_data` 不改商品绑定 JSON 时避免触发器副作用）；
    5. 时间轴 `field_updated`（`fieldName: 'variant_id'`，`oldValue` 原 SKU/名称，`newValue` 目标 SKU，`reason` 备注，`actorType: 'admin'`）；
    6. `order_updated_by_admin` Outbox 缓存/通知事件（含 `variant_ids`）并同步写 `outbox_consumer_jobs`。
  - 事务提交后 `onSuccess`：`DemandService.refreshProjectionsByVariantIds(affectedVariantIds)`（try/catch 不阻断已提交结果）→ `scheduleOutboxProcessing` → `scheduleAuditEvent`。若 `malformed json`（`isPreviousWriteAssertionError`）映射为 409 `ConflictError`。
- **确认寻源（`confirmSourcing`）**：仅 `status = 'ready'` 可转，CAS 改 `status = 'sourcing_confirmed'` 并写审核人/时间/备注 + 时间轴 + `order_updated_by_admin` 缓存事件，不改订单行 SKU 绑定与预留。
- **手动重跑（`rerun`）**：`status <> 'linked'` 均可触发；同一 Batch 内 CAS（`WHERE id = ? AND status <> 'linked'` + 断言）重置为 `status = 'pending'`、`run_seq = run_seq + 1`、清空候选/审核字段/错误信息，并写入新的 `preorder_visual_triage_requested` Outbox 事件 + 消费者任务与审计时间轴；提交后 `scheduleOutboxProcessing` 立即触发消费。

## 6. API 路由契约（冻结）

1. `POST /api/sales/orders/precheck`（`functions/lib/hono/routes/sales/orders.js`）
   - 挂在受保护 `salesAuthMiddleware` 下；在 `audit-route-exclusions.js` 登记 `non_mutating_post`（文件 `functions/lib/hono/routes/sales/orders.js`，路径 `/precheck`）。
   - 请求体：`{ storeId?, deadline?, quantity?, variantId?, productId?, lines?: [{ key?, productId?, variantId?, quantity?, deadline? }] }`（Zod 校验，`lines` ≤ 50 条，`quantity` 正整数 ≤ 99999）。
   - 门店权限：非全局写权限的销售账号若指定 `storeId` 必须在授权门店列表内，否则 403。
   - 响应：`{ success: true, data: { summary, defaultLeadTimeDays, serverTime, lines: [...] } }`，**绝不包含成本/供应商字段，也不包含阶段二视觉结果**。
2. `GET /api/manage/orders/:id/precheck`（`functions/lib/hono/routes/manage/orders/detail/index.js`）
   - 经 `manage/orders/index.js` 自动要求 `orders:read`；handler 内 `findActiveById`（不存在 404）+ `assertOrderInRequestScope`。
   - 响应：`{ success: true, data: { ...ruleCheckResult, visualTriage: VisualTriageItem[] | null, visualTriageVisible: boolean, permissions: { canViewTriage: boolean, canManageTriage: boolean } } }`。
   - 无成本/采购查看权的角色（`store_manager`/`viewer` 等）`visualTriage: null`、`visualTriageVisible: false`。
3. `GET /api/manage/preorder-triage`（新文件 `functions/lib/hono/routes/manage/preorder-triage.js`，挂载 `app.route('/api/manage/preorder-triage', managePreorderTriageRoutes)`）
   - 中间件：`requireAnyPermission(['orders:read', 'orders:manage', 'products:manage'])`；每个 handler 内再执行 `assertCanViewVisualTriage`（`canViewCost` 或 `products:manage`）与订单门店作用域校验。
   - 查询参数：`orderId`（可选，传则返回该订单线索）、`status`（可选枚举过滤）、`page`（默认 1）、`limit`（默认 20，最大 50）。
   - 响应：`{ success: true, data: { items: VisualTriageItem[], total: number, page: number, limit: number } }`。
4. `POST /api/manage/preorder-triage/:resultId/confirm`、`POST /api/manage/preorder-triage/:resultId/confirm-sourcing`、`POST /api/manage/preorder-triage/:resultId/rerun`
   - 权限：handler 内校验 `assertCanViewVisualTriage` 且具备 `orders:manage` 或 `products:manage`（`requireAnyPermission(['orders:manage', 'products:manage'])` 路由级 + `assertCanViewVisualTriage` handler 内双重把关）与订单作用域。
   - 全部经 `runIdempotentCommand`（`prepareAtomicBatch` 返回业务语句，由框架自动追加幂等终结与断言；`requireIdempotencyKey: false`，`mapDomainError` 将 `isPreviousWriteAssertionError` 映射为 409 `ConflictError`）。
   - 导出 `auditRouteDeclarations`（`domain: 'preorder-triage'`，`targetType: 'order'`，`severity: 'high'`，actions 分别为 `order.preorder_triage.link` / `order.preorder_triage.sourcing` / `order.preorder_triage.rerun`），并在各 handler 的 `scheduleAuditEvent` 使用完全一致的字面量四元组。
   - 响应：`{ success: true, data: { resultId, orderId, status, resolvedProductId?, resolvedVariantId? } }`。

## 7. 前端契约（冻结）

- `src/utils/constants.ts` 新增 API 常量：
  - `SALES_ORDER_PRECHECK: '/api/sales/orders/precheck'`
  - `MANAGE_ORDER_PRECHECK: (id) => \`/api/manage/orders/${id}/precheck\``
  - `MANAGE_PREORDER_TRIAGE: '/api/manage/preorder-triage'`
  - `MANAGE_PREORDER_TRIAGE_CONFIRM: (resultId) => \`/api/manage/preorder-triage/${resultId}/confirm\``
  - `MANAGE_PREORDER_TRIAGE_SOURCING: (resultId) => \`/api/manage/preorder-triage/${resultId}/confirm-sourcing\``
  - `MANAGE_PREORDER_TRIAGE_RERUN: (resultId) => \`/api/manage/preorder-triage/${resultId}/rerun\``
- 请求方式：管理端用 `useRequestAdapters().requestAuth`（`authFetch`，非 2xx 抛错，返回 `Response` 需 `await res.json()`），销售端用 `useRequestAdapters().requestSales`（返回 `Response`，需检查 `res.ok` 或捕获异常）。严禁裸 `fetch('/api/...')`。
- 共享纯展示组件 `src/components/order/PreorderRulePrecheckSummary.vue`（纯 JS `<script setup>`，无 TS 语法）：
  - Props：`result`（Object，默认 `null`）、`loading`（Boolean）、`compact`（Boolean，默认 `false`）、`adoptable`（Boolean，默认 `false`）、`adoptKeyPrefix`（String）。
  - Emits：`adopt`（携带 `{ lineKey, variantId, suggestedQuantity }`）。
  - 展示：汇总徽标（`ok`/`warning`/`redline`），逐行展示三项检查（跨店现货列表、MOQ/步长/箱规及建议数量 + `adoptable` 时显示「采纳建议数量」按钮、交期剩余天数与前置期红线）。
- 销售提报页 `src/views/sales/SalesFormView.vue`：
  - 挂载 `PreorderRulePrecheckSummary`，绑定防抖 500ms 的草稿预检 composable（可内联或写 `src/composables/sales/usePreorderPrecheck.js` 纯 JS）：
    - Bag 模式：`lines` 取 `bagSubmittableItems` 映射 `{ key: item.key, productId: item.productId || null, variantId: item.variantId, quantity: item.preorderQty, deadline: bagOrderDeadline }`，`storeId: activeSalesStoreId`，`deadline: bagOrderDeadline`。
    - 单品模式：当 `boundProduct?.variantId` 存在时传 `{ lines: [{ key: 'single', productId: selectedProductId, variantId: boundProduct.variantId, quantity: singleCurrentQuantity, deadline: formData.deadline || '' }], storeId: activeSalesStoreId, deadline: formData.deadline || '' }`；自由无标模式可不触发或传空 `lines`（后端返回空汇总时不渲染卡片）。
  - `adoptable = true`，点击 `adopt` 时：Bag 模式调用 `updateBagItemQty(lineKey, suggestedQuantity)`；单品模式同步 `singleCurrentQuantity.value = suggestedQuantity` 且 `formData.value = { ...formData.value, quantity: suggestedQuantity }` 触发 `OrderForm` prefill 更新。
  - 注意组件卸载/切模式时清除定时器与 AbortController，防竞态（用请求序号守卫乱序响应）。
- 管理端订单详情 `src/components/order/OrderDetail.vue`：
  - 在左侧 `OrderLinesCard` 下方（仅 `mode === 'admin'` 且 `order.id` 存在时）挂载 `<OrderPreorderTriagePanel :order-id="order.id" :can-manage="canManage" @refresh-order="emit('refresh')" />`（纯 JS SFC）。
  - `OrderPreorderTriagePanel.vue` 自行拉取 `GET /api/manage/orders/:id/precheck`（`onMounted` 与 `orderId` 变化时加载，`watch` 监听订单 `updatedAt`/`status` 或收到手动刷新重拉），渲染阶段一复核摘要 + 阶段二三档分流卡片：
    - `high`：展示首选历史款高置信度卡片（相似度百分比）与「确认关联该历史款」主按钮（若 `candidates[0].variants.length > 1` 提供变体选择下拉，默认 `candidate.variantId`）。
    - `medium`：展示 Top-3 候选对比卡片网格（图片、品名/SKU、相似度、历史底价与区间、原供应商、可调拨现货、跨店合单线索订单数/数量、变体选择），每卡「确认关联此款」按钮。
    - `low`：提示低置信度/降级原因码（用 i18n 映射 `VISUAL_SEARCH_INDEX_NOT_READY` 等，附 `errorMessage` 兜底），展示 Top 候选（若有）供参考，主按钮「确认转新供应商寻源」与「重新检索」；候选也可手动「仍然关联此款」。
    - `status === 'pending'`：显示排队/检索中状态与手动重跑按钮（卡顿时可重试）。
    - `status === 'linked'` / `'sourcing_confirmed'`：显示已完成状态徽标与处理人/时间。
    - 所有写操作使用父组件 loading 锁防重复点击，成功后 toast 提示并触发本地重拉 + `emit('refresh-order')` 通知外层刷新订单详情。
  - `OrderDetail.vue` 原有测试（`__tests__/OrderDetail.*.test.js` 等）若未 mock 新子组件，需保证新面板在接口请求失败或返回空时不抛未捕获异常（内部 `try/catch` 兜底），不破坏既有 DOM 断言。
- i18n：所有新增文案同步写入 `src/locales/zh-CN/order.js`（挂在 `precheck` 命名空间下）与 `src/locales/en/order.js`（键结构 100% 对称）；SFC 内使用 `t('order.precheck.xxx', '中文兜底')`（严禁 `t('k') || '...'`）。图标一律 `AppIcon`（只用已有图标名，如 `sparkles`、`exclamation-triangle`、`check-circle`、`arrow-path`、`shield-check`、`information-circle`），禁内联 `<svg>`，禁裸 `fixed z-50`（如需弹窗用 `Modal` / `ConfirmDialog`）。
- 视觉风格遵循现有 Design Token（`border-(--border-color)`、`bg-(--bg-card)`、`text-(--text-main)`、`text-(--text-secondary)`、`text-success`、`text-warning`、`text-danger`、`bg-(--color-warning-bg)`、`bg-(--color-danger-bg)`、`bg-(--color-success-bg)` 等），过 `pnpm qa:check-design-system` 与 `pnpm qa:check-ui-icons`。

## 8. 验收标准（DoD）

- [x] `migrations/0132_`、`scripts/init-database.sql`、`functions/types/entities.ts` 三处一致，通过 `init-database-bootstrap-consistency.test.js` 与 `pnpm db:migrations:check-prefix`、`pnpm qa:check-db-guardrails`。
- [x] 阶段一三项检查在真实 SQLite（`node:sqlite` / `createRealSqliteD1`）下结果正确；销售端与无成本权限角色拿不到成本/供应商字段；跨店 `off` / `availability_only` / `share_inventory_to_peers = 0` / 排除本店逻辑正确。
- [x] 建单（销售与管理两条路径）同一 Batch 落 `preorder_visual_triage_results` + `domain_outbox` + `outbox_consumer_jobs`；消费者高/中/低三档及索引未就绪/配额超限/图片损坏 Fail-Closed 降级有单测覆盖；人工确认回写 `order_lines` + `orders` + `DemandService` 预留与台账 + 时间轴 + Outbox 原子生效，并发/重复确认 CAS 回滚为 409。
- [x] 所有写路由通过 `pnpm qa:check-audit-route-coverage` 与 `pnpm test:audit`；路由导入运行时检查通过；DAG 无环。
- [x] `pnpm lint`、`pnpm typecheck:frontend`、`npx tsc --noEmit -p tsconfig.backend.json`、`pnpm qa:all`、`pnpm build` 全部通过。`pnpm test:unit:run` 通过 4884/4886（唯一剩余 2 个失败 `wave2-catalog-media.sqlite.test.js` 与 `wave2-db-cache-sota.sqlite.test.js` 已在纯净 `HEAD`（`3a9cf932`）临时 worktree 中复现同样失败，系本机 Node `node:sqlite` SQLite 3.53.4 环境的存量基线问题，与本任务改动无关）。
- [x] 不对远端 Cloudflare 执行任何迁移或部署，不执行 `git commit` / `git push`。

## Out of Scope

- 子任务 2（海外买手店动态采购意见卡）与子任务 3（AI 缺陷三路分诊 HITL）的代码实现（本子任务完成验绿后再依次推进）。
- 远端 D1 迁移与 Pages 部署；自动拍板绑定历史 SKU。
