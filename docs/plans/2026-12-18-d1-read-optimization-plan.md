# D1 读取优化实施方案（方案 1 + 方案 2）

> 关联数据库：`kk-life-db`（UUID: `bfd7eb68-12c5-4a4e-ad5b-baf03abfe296`）  
> 制定日期：2026-12-18  
> 适用范围：方案 1（`product_projection` 投影列下沉 + SQL 重构 + 前端/边缘缓存止血）与方案 2（KV 共享销售目录快照与默认分面缓存）

---

## 1. 背景、实测基线与优化目标

### 1.1 线上现状（2026-12-18 `wrangler d1 info/insights kk-life-db` 实测）

- **24h 总读取行**：`16,376,420` 行（Cloudflare D1 免费版账号共享上限 5M/天，已超 3.27 倍并实际触发 `[code: 7500]` 限流）
- **24h 总读查询**：`1,976` 次（均值 `8,288` 行/次）
- **Top 5 读消耗 SQL**（合计 1,232.5 万行，前 9 条合计 1,373 万行占总读取量 83.8%）：

| 排名 | 24h 总读取行 | 执行次数 | 单次平均扫描 | 对应代码位置 |
|---|---:|---:|---:|---|
| #1 | 7,807,500 | 80 次 | 97,593 行 | `functions/repositories/ProductRepository.js` `listAvailableCategories()` |
| #2 | 1,744,696 | 37 次 | 47,153 行 | `functions/repositories/ProductRepository.js` `listAvailableBrands()` |
| #3 | 1,193,490 | 10 次 | 119,349 行 | `functions/repositories/ProductRepository.js` `search()`（`recommended` 排序） |
| #4 | 854,448 | 21 次 | 40,688 行 | `functions/lib/hono/routes/sales/products.js` `GET /api/sales/products/suggest`（非空输入） |
| #5 | 725,305 | 7 次 | 103,615 行 | `functions/lib/hono/routes/sales/products.js` `buildSalesCategoryGroups()` |

### 1.2 根因拆解（含关键纠偏与隐性放大器）

1. **`excludeBoutiqueVm` 递归 CTE 嵌套相关子查询是头号基数源**：  
   `ProductRepository.js` 在 `excludeBoutiqueVm: true` 时将第二份 `WITH RECURSIVE vm_tree` 嵌在 `NOT EXISTS (SELECT 1 FROM product_categories pc_ex WHERE pc_ex.product_id = p.id AND ...)` 内，导致无 `search` 的单条查询基础成本即达 **40,688 行**。
2. **「综合推荐」排序逐行运行相关子查询**：  
   `ProductRepository.js` `_buildRecommendedOrderByClause()` 在 `ORDER BY` 内对每行执行 `categories` 相关子查询（含 `OR`）与 6 次 `json_each(?)`，单次额外增加 **~78,661 行**（推高 `#3` 至 119,349 行）。
3. **非物化 CTE 被 `UNION` / `UNION ALL` 重复引用导致扫描量翻倍**：  
   `listAvailableCategories()` 中 `matched_products` 在 `UNION` 两侧各引用 1 次（97,593 行）；`buildSalesCategoryGroups()` 中 `matched_products` 被 `normalized_pairs` 的 `UNION` 引用 2 次，外层 `UNION ALL` 再引用 `normalized_pairs` 2 次（无 `search` 时即达 103,615 行）。
4. **单次筛选/分面请求并发重复跑 5~6 遍重型 `WHERE`**：  
   `includeFilters=1` 或 `facetsOnly=1` 会同时触发 `list`、`count`、`listAvailableBrands`、`listAvailableCategories`、`listAvailableSeries` 与 `buildSalesCategoryGroups`。
5. **隐性放大器 A（默认首屏绕过边缘缓存）**：  
   前端 `SalesCatalogView.vue` 与 `SalesSearchView.vue` 默认传 `stockState: 'all'`，但后端 `routes/sales/products.js` 中 `withCache(20)` 条件写了 `!c.req.query('stockState')`，导致连默认无筛选首屏也直接绕过缓存击穿 D1。
6. **隐性放大器 B（无限滚动翻页重复拉分面）**：  
   `SalesCatalogView.vue` 的 `fetchCatalog(page, append)` 与 `SalesSearchView.vue` 在 `append = true` 上滑加载第 2+ 页时仍写死 `includeFilters: true`，每翻一页重跑 4 套全库分面。
7. **隐性放大器 C（`/suggest` 无共享缓存且边缘缓存隔离）**：  
   `GET /suggest` 有输入 `q` 时不走缓存，每次并发扫 `LIMIT 4000` + `buildSalesCategoryGroups()`；且 `withCache` 基于边缘 `caches.default` 并按 `actorDigest`（每个销售员）隔离，跨销售员与冷节点无法复用。

### 1.3 验收目标

- **阶段一（方案 1）落地后**：单条销售商品查询从 4 万~12 万行降至 **< 3,000 行**（降幅 > 90%）。
- **阶段一 + 阶段二（方案 1 + 2）落地后**：`/suggest`、拼音召回、默认分面 D1 读取量接近归零；同等流量下 24h 总读取行压至 **< 50 万行**（< 免费额度的 10%）。

---

## 2. 阶段一（方案 1）：`product_projection` 投影列下沉 + SQL 重构 + 前端/缓存止血

> 严格按以下顺序分步执行。

### Step 1.1 数据库迁移与 Schema 真源同步

- [ ] **新建迁移文件**：`migrations/0127_product_projection_sales_facets.sql`（当前最新为 `0126_user_role_assignments_projection_triggers.sql`；不得重建父表，仅使用 `ALTER TABLE ... ADD COLUMN`）。
  - 为 `product_projection` 新增两列：
    - `is_boutique_vm INTEGER NOT NULL DEFAULT 0`（`0` = 可售，`1` = 属于 `cat_boutique_vm` / `cat_dev_seed` / `cat_dev_cleanup` 及其任意后代子分类）
    - `recommended_weight INTEGER NOT NULL DEFAULT 30`（对应 `SALES_RECOMMENDED_DEFAULT_WEIGHT = 30`：`cat_tableware=100`, `cat_homedecor=80`, `cat_fragrance=60`, `cat_perfume_care=50`, `cat_accessories=40`, `cat_stationery=10`）
  - 在同一迁移中写入**幂等全量回填 SQL**：
    - 利用 `WITH RECURSIVE vm_tree ...` 一次性计算并回填所有已有 `product_projection` 行的 `is_boutique_vm`（同时覆盖 `products.category` 与 `product_categories`）；
    - 按 `categories` 层级、`SALES_RECOMMENDED_CATEGORY_TIERS` 别名及 `%瓷%` / `%杂志%|%文具%|%书刊%|%画册%` 兜底规则回填 `recommended_weight`。
  - 新增复合索引：
    - `CREATE INDEX IF NOT EXISTS idx_product_projection_sales_sellable ON product_projection(is_boutique_vm, active_variant_count, total_available);`
    - `CREATE INDEX IF NOT EXISTS idx_product_projection_sales_rank ON product_projection(is_boutique_vm, active_variant_count, recommended_weight DESC, total_available DESC);`
- [ ] **同步 Schema 真源与类型定义**（满足 `scripts/__tests__/init-database-bootstrap-consistency.test.js` 全表一致性门禁）：
  - `scripts/init-database.sql`：在 `product_projection` 建表 DDL 中补齐 `is_boutique_vm`、`recommended_weight` 与上述 2 条复合索引；
  - `functions/types/entities.ts`：在 `ProductProjectionRow` 补充 `is_boutique_vm: number;` 与 `recommended_weight: number;`；
  - 检查离线导入脚本 `scripts/upstream-import/sync-to-cf-wrangler.mjs` 与 `scripts/upstream-import/apply-adv-catalog-governance.mjs`（确认新列依赖默认值 `0 / 30` 还是需要在导入收尾同步计算/刷新投影）。

### Step 1.2 升级 `ProductProjectionRepository` 同步维护派生列

- [ ] **修改文件**：`functions/repositories/ProductProjectionRepository.js`
  - 复用 `shared/utils/category-taxonomy.js` 的 `NON_SELLABLE_CATEGORY_IDS`、`NON_SELLABLE_CATEGORY_NAMES`、`SALES_RECOMMENDED_MAJOR_WEIGHTS`、`SALES_RECOMMENDED_DEFAULT_WEIGHT`、`getSalesRecommendedCategoryWeight`，抽取出分类判定与权重计算辅助函数；
  - 在 `refreshByProductIds(productIds)`（严格 `<= 90` ID/块）与 `refreshAll()` 中：
    1. 读一次 `categories` 表（全表仅几十行）在 JS 内存构建 `nonSellableIdSet` / `nonSellableNameSet`（包含全部后代子分类）与 `weightByCategoryId` / `weightByCategoryName`；
    2. 分块查询目标 `productIds` 的 `products.category` 与 `product_categories`，在 JS 内存为每个 `product_id` 精确计算 `is_boutique_vm`（命中主类目或任一关联类目即为 `1`）与 `recommended_weight`（优先主类目权重，主类目为空取关联类目 `MAX`，再兜底 `getSalesRecommendedCategoryWeight(p.category)`）；
    3. 将两列与变体聚合（`min_price, min_cost_price, total_stock, total_available, min_alert_threshold, active_variant_count`）放入单次 `db.batch()` 原子写入 `product_projection`（单 batch `<= 100` 语句、`<= 90` 绑定参数）；
  - **极简测试 DB 兼容降级**：当 `categories` / `product_categories` 表不存在或 `product_projection` 尚未迁移新列时，优雅降级（仅写旧列或跳过新列计算），绝不把瞬态异常缓存为 `false`。

### Step 1.3 补齐商品/分类全部写入口的投影刷新与缓存失效

> 经核查，`ProductCatalogService`（create / patch / put / batchImport）、`ProductStatusService`、`InventoryService`、`DemandService`、`OrderLineFulfillmentService`、`PurchaseOrderService`、`CostAllocationService`、`OrderProcurementDomainService`、`routes/manage/products/[id]/{index,dimensions}.js`、`cron/reconcile.js` 已调用投影刷新；需补齐以下 3 处盲区：

- [ ] **盲区 1 — `functions/services/CategoryService.js`**：
  - `updateCategory()`：目前仅在 `isRenamed` 时查询 `affectedProductIds` 与通知；改为同时检测 `isRenamed || isParentChanged`（当 `parentId` 变更时，通过 `findSubtreeCategories(id)` 收集整棵子树关联商品）；
  - `updateCategory()`、`deleteCategory()`、`setCategoryProducts()`、`setProductCategories()`：在调用 `_notifyAffectedProducts(c, affectedProductIds)` **之前**，先调用 `new ProductProjectionRefreshService(this.db).refreshByProductIds(affectedProductIds, ...)`（严格遵循“先刷投影、再失效缓存”）。
- [ ] **盲区 2 — `functions/lib/hono/routes/manage/products/batch.js`**：
  - 批量改分类路由（约 L227-L264）：在 `publishProductCacheEvent` 之前（包括 `catch` 中 `committedProductIds.length > 0` 的部分提交恢复分支），先调用 `ProductProjectionRefreshService.refreshByProductIds(...)`。
- [ ] **盲区 3 — 分类缓存失效联动销售端**：
  - `functions/services/_shared/cache-invalidation.js`：`scheduleCategoryCacheInvalidation(c)` 增加 `CACHE_SCOPES.SALES_PRODUCTS`；
  - `functions/lib/hono/routes/manage/categories.js`：`scheduleCategoriesCacheInvalidation(c)` 改用统一的 `scheduleCategoryCacheInvalidation(c)` 或同步带上 `CACHE_SCOPES.SALES_PRODUCTS`。

### Step 1.4 重构查询层（消灭递归 CTE、逐行 ORDER BY 与非物化 CTE 翻倍）

- [ ] **修改文件**：`functions/repositories/ProductRepository.js`
  - 新增表列探测 `_hasProjectionSalesColumns()`（查询 `pragma_table_info('product_projection')` 是否同时存在 `is_boutique_vm` 与 `recommended_weight`；仅缓存确认存在的 `true`，瞬态失败不缓存 `false`，保证极简 mock 测试 DB 零破坏）；
  - `buildProductFilterClause()`（约 L267-L314）：当 `excludeBoutiqueVm` 为真且 `_hasProjectionSalesColumns()` 为真时，直接拼 `COALESCE(pp.is_boutique_vm, 0) = 0`，**彻底移除两份 `WITH RECURSIVE vm_tree` 与 `NOT EXISTS (product_categories ...)`**；缺列时回退原分支；
  - `_buildRecommendedOrderByClause()`（约 L989-L1034）：当 `_hasProjectionSalesColumns()` 为真时，直接输出（0 绑定参数、0 相关子查询、0 `json_each`）：
    ```sql
    ORDER BY COALESCE(pp.recommended_weight, 30) DESC,
      CASE WHEN COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) > 0 THEN 0 ELSE 1 END ASC,
      CASE WHEN p.images IS NOT NULL AND TRIM(p.images) != '' AND TRIM(p.images) != '[]' THEN 0 ELSE 1 END ASC,
      p.created_at DESC,
      p.id DESC
    ```
  - `listAvailableCategories()`（约 L564-L584）：将 `WITH matched_products AS (` 改为 `WITH matched_products AS MATERIALIZED (`，消除 `UNION` 两侧重复扫描。
- [ ] **修改文件**：`functions/services/SalesCatalogPolicy.js`
  - `buildActiveSellableProductClause()`（约 L70-L116）：同步探测 `product_projection` 是否含 `is_boutique_vm` 列，存在时直接返回 `COALESCE(${projAlias}.active_variant_count, 0) > 0 AND COALESCE(${projAlias}.is_boutique_vm, 0) = 0`（惠及收藏列表等调用方）；单商品写前守卫 `isProductInNonSellableCategory` / `assertSellableProducts` 保持实时查表以确保下单安全零漏放。
- [ ] **修改文件**：`functions/lib/hono/routes/sales/products.js`
  - `buildSalesCategoryGroups()`（约 L209-L231）：将 `WITH matched_products AS (` 改为 `WITH matched_products AS MATERIALIZED (`，并将 `normalized_pairs AS (` 改为 `normalized_pairs AS MATERIALIZED (`，彻底消除 `UNION` + `UNION ALL` 四重展开。

### Step 1.5 修复边缘缓存条件与前端翻页重复拉分面

- [ ] **修改文件**：`functions/lib/hono/routes/sales/products.js`
  - 修复 `GET /` 的 `withCache(20, { condition })`（约 L408-L421）：允许默认态 `stockState` 为空、`'all'` 或 `'in_stock'`，且 `sortBy` 为空或 `'recommended'` 时正常命中缓存（修复前端默认传 `stockState=all` 导致首屏永久绕过缓存的问题）。
- [ ] **修改文件**：`src/views/sales/SalesCatalogView.vue`（约 L781-L797）与 `src/views/sales/SalesSearchView.vue`（约 L1158）
  - 将 `includeFilters: true` 改为 `includeFilters: !append`（仅首屏或筛选条件切换时请求分面，上滑翻页 `append = true` 时传 `includeFilters: false`，直接省去翻页时的 4 套全库分面查询）。

---

## 3. 阶段二（方案 2）：KV 共享销售目录快照与默认分面缓存

### Step 2.1 新建 `functions/services/SalesCatalogSnapshotService.js`

- [ ] **缓存版本与有界隔离策略**：
  - 复用 `getCacheGeneration(env, CACHE_SCOPES.SALES_PRODUCTS)` 生成版本化 Key：  
    `sales:catalog:snapshot:v1:g:${generation}`（KV TTL `600` 秒 / 10 分钟）；
  - isolate 内维护**单条目有界内存缓存**（仅保存最新 1 份 `{ key, snapshot, expiresAt }`，TTL `15` 秒），防止同一 isolate 短时间高频请求重复读 KV 且严格有界零内存泄漏；
  - 当 `env?.KV` 不可用、KV 读写异常或序列化体积超过安全上限（如 4 MiB）时，透明降级回退 D1，**严禁将瞬态异常缓存为失效状态**。
- [ ] **快照精简结构与安全字段白名单**：
  - `generatedAt`: 时间戳
  - `categories`: `categories` 表全量节点 `[{ id, name, parentId, sortOrder }]`
  - `items`: 活跃且可售商品精简数组（仅白名单字段，**严禁包含 `cost_price`、`supplier_sku`、`alert_threshold` 原始运营敏感语义外的内部成本字段**）：  
    `{ id, name, brand, series, category, spu, productCode, primaryImage, currency, price, available, alertThreshold, weight, catIds }`  
    （注：`catIds` 为 `product_categories` 关联 ID 数组，供多品类分组去重计数；`alertThreshold` 仅用于内存判断 `low_stock`，对外 DTO 绝不透传）。
- [ ] **快照构建 SQL（每 10 分钟最多执行 1 次，无递归 CTE / LIKE / 相关子查询）**：
  1. 商品快照（`LIMIT 6000`）：
     ```sql
     SELECT p.id, p.name, p.brand, p.series, p.category, p.spu, p.product_code, p.images, p.currency,
            COALESCE(pp.min_price, 0) AS price,
            COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) AS available,
            COALESCE(pp.min_alert_threshold, 10) AS alert_threshold,
            COALESCE(pp.recommended_weight, 30) AS weight
     FROM products p
     JOIN product_projection pp ON pp.product_id = p.id
     WHERE pp.active_variant_count > 0 AND pp.is_boutique_vm = 0
     LIMIT 6000
     ```
  2. 多品类关联：
     ```sql
     SELECT pc.product_id, pc.category_id
     FROM product_categories pc
     JOIN product_projection pp ON pp.product_id = pc.product_id
     WHERE pp.active_variant_count > 0 AND pp.is_boutique_vm = 0
     ```
  3. 分类树：
     ```sql
     SELECT id, name, parent_id, sort_order FROM categories ORDER BY sort_order ASC, name COLLATE NOCASE
     ```
  - 写入 KV 使用 `safeWaitUntil(c, () => env.KV.put(...), 'sales-catalog-snapshot-put')`（双层兜底）。
- [ ] **纯内存计算能力（0 D1 读取）**：
  - `buildFacetsFromSnapshot(snapshot, { stockState })`：按 `stockState`（`all` / `in_stock` / `low_stock` / `out_of_stock`）过滤 `items`，精确计算 `{ total, brands, categories, series, categoryGroups }`（与 `buildSalesCategoryGroups` 语义 100% 一致，包含动态自建子类目与非卖品过滤）；
  - `buildDiscoveryFromSnapshot(snapshot)`：直接生成 `/suggest` 空输入发现态的 `hotKeywords`、`categories`、`featuredProducts`；
  - `buildSuggestionsFromSnapshot(snapshot, rawQuery, limit)`：在内存中执行中文子串、全拼/首字母/IME 拼音匹配，返回品类直达、品牌直达与商品联想；
  - `resolvePinyinRecallFromSnapshot(snapshot, rawSearch)`：替代 `ProductRepository._resolvePinyinRecall()` 内的 `LIMIT 4000` D1 扫表。

### Step 2.2 路由层接入 KV 快照

- [ ] **修改文件**：`functions/lib/hono/routes/sales/products.js`
  1. **`GET /suggest`（发现态 + 实时输入联想态）**：
     - 优先读取 `SalesCatalogSnapshotService.getSnapshot(c)`；
     - 命中快照时：空 `q` 直接内存返回 `discovery`（0 D1 读）；非空 `q` 直接内存匹配品类/品牌/商品，**仅当 `shouldQueryUpstreamCodes` 为真时**向 D1 发 1 条 `variant_upstream_codes ... LIMIT 30` 查询合并结果（彻底消灭 `#4` 和 `#5`）；
     - 未命中或降级时保留现有 SQL 路径兜底。
  2. **`GET /`（纯默认筛选态分面与 `facetsOnly=1`）**：
     - 判定默认态：`!search && brands.length === 0 && categories.length === 0 && seriesList.length === 0 && minPrice === undefined && maxPrice === undefined`；
     - 命中快照且为默认态时：
       - `facetsOnly=1`：直接返回 `buildFacetsFromSnapshot(snapshot, { stockState })`（**0 D1 读**）；
       - `includeFilters=1`：调用 `repo.search(searchParams, { includeFilters: false })` 只查当页 12 条与 COUNT（跳过 4 套分面 SQL），再直接拼接快照算出的 `filters`；
     - 非默认态继续走阶段一优化后的投影索引 + `MATERIALIZED` CTE 路径。
  3. **拼音召回对接**：
     - 当 `search` 为拼音候选词且命中快照时，将 `resolvePinyinRecallFromSnapshot` 结果通过可选参数注入 `repo.search`（或 `buildProductFilterClause`），跳过 `_resolvePinyinRecall` 的 D1 `LIMIT 4000` 扫描。

### Step 2.3 缓存失效闭环复核清单

- [ ] 核对以下全部写入口均触发递增 `CACHE_SCOPES.SALES_PRODUCTS`（确保快照即时失效，不读脏数据）：
  - 商品 CRUD / 批量导入 / 上下架 / 规格归档：`scheduleProductCacheInvalidation`（已包含 `SALES_PRODUCTS`）
  - 分类 CRUD / 批量改分类 / 设置商品分类关联：Step 1.3 补齐后已包含 `SALES_PRODUCTS`
  - 订单创建/取消/履约、盘点、调拨、采购入库、库存调整：逐一核验对应 Outbox consumer 与 `cache-invalidation` 调用是否均包含 `CACHE_SCOPES.SALES_PRODUCTS`，如有漏网则在实施阶段一并补齐。

---

## 4. 测试计划与必跑门禁

### 4.1 新增与更新的自动化测试

1. `functions/repositories/__tests__/ProductProjectionRepository.test.js`：验证 `refreshByProductIds` 与 `refreshAll` 正确计算 `is_boutique_vm`（主类目 / 多类目 / 嵌套 VM 子类）与 `recommended_weight`（瓷器 100 / 杂志文具 10 / 兜底 30），并保持 `<= 90` 分块。
2. `functions/repositories/__tests__/ProductRepository.test.js` 与 `functions/lib/hono/routes/sales/__tests__/category-filtering-exhaustive.test.js`：补充新投影列路径与“旧 Schema 缺列回退路径”双覆盖测试，校验 `EXPLAIN QUERY PLAN` 不再出现 `vm_tree` 和 `ORDER BY` 相关子查询。
3. 分类服务与批量改分类测试（`CategoryService` 相关单测及 `functions/lib/hono/routes/manage/products/__tests__/batch-routes.test.js`）：验证改名、修改 `parentId`、删除、关联调整与批量改分类均**先刷新投影再失效 `SALES_PRODUCTS`**。
4. 新建 `functions/services/__tests__/SalesCatalogSnapshotService.test.js`：验证 KV 命中、代际号变更失效、isolate 15s 短缓存、无 KV 降级、多品类去重计数与 `buildSalesCategoryGroups` 100% 一致、绝不泄露成本字段。
5. `src/views/sales/__tests__/SalesCatalogAndDetail.test.js`：验证首屏 `includeFilters: true`、上滑翻页 `append: true` 时传 `includeFilters: false`。

### 4.2 必跑门禁命令（遵循 `AGENTS.md`）

- **后端与 DB**：
  - `pnpm lint`
  - `npx tsc --noEmit -p tsconfig.backend.json`
  - `pnpm test:unit:run`
  - `pnpm db:migrations:check-prefix`
  - `pnpm qa:check-db-guardrails`
  - `node --no-experimental-strip-types --input-type=module -e "import('./functions/lib/hono/app.js')"`
  - `scripts/__tests__/init-database-bootstrap-consistency.test.js`（确认包含在 `test:unit:run` 中且通过）
- **前端**：
  - `pnpm typecheck:frontend`
  - `pnpm qa:check-design-system`
  - `pnpm qa:check-direct-protected-fetch`
  - `pnpm qa:check-i18n`
  - `pnpm build`

---

## 5. 生产上线顺序、效果复验与回滚预案

### 5.1 前置注意

- 当前生产 `kk-life-db` 已触达 D1 免费版每日 5M 行限额（`code: 7500`），须等待次日 UTC 00:00（北京时间 08:00）额度重置（或临时升级付费计划）后再执行远端迁移。

### 5.2 推荐上线顺序（严禁颠倒）

1. **本地全量验证**：执行 `pnpm db:migrate:local` 并跑通第 4 节全部门禁命令。
2. **先应用远端数据库迁移**：执行 `pnpm db:migrate:prod`（运行 `0127_product_projection_sales_facets.sql`，完成幂等加列、历史全量回填与建索引）。
3. **远端只读抽检回填分布**：
   ```bash
   npx wrangler d1 execute kk-life-db --remote --command "SELECT is_boutique_vm, recommended_weight, COUNT(*) AS cnt FROM product_projection GROUP BY is_boutique_vm, recommended_weight;"
   ```
4. **部署新版本 Pages / Functions**。
5. **运行后复验（上线 1~2 小时及 24 小时后）**：
   ```bash
   npx wrangler d1 info kk-life-db --json
   npx wrangler d1 insights kk-life-db --sort-by reads --sort-type sum --limit 10 --json
   ```
   确认单次扫描行与 24h 总读取行断崖下降。
6. **（可选）全量对账兜底**：必要时触发一次 `POST /api/cron/reconcile` 核对投影一致性。

### 5.3 回滚与风险点

- **零破坏回滚**：由于查询层通过 `_hasProjectionSalesColumns()` 自动探测列存在性，且快照服务具备无 KV/超限透明回退，新旧代码与迁移之间双向兼容，回滚 Pages 部署不会导致报错。
- **扩容预警（后续演进项）**：
  - 本方案已同步落地**方案 3（KV 快照 `v2` 全维度内存筛选/排序/分面 + 轻量增量 D1 召回 + 主键回查）**；默认假设在售商品规模在 `6,000` 条以内、快照 JSON 小于 `4 MiB`，超限时自动透明回退已优化过的 `0127` 索引 SQL 路径。
  - 另记 Top `#10` 优化项（当前占比较小，非本轮必做）：`functions/file/[id].js` 中销售端图片鉴权包含 `instr(p.images, ...)` 全扫 `products`，后续可按需独立优化。
