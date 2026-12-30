# 子任务 2：海外买手店「动态采购意见卡」（overseas-buyer-advice-card）

> 父任务：`12-31-supply-chain-ai-highlights`。子任务 1（预订单双阶段智能预审）已完成并验绿（代码保留在工作区未提交，子任务 2 严禁回退或覆盖子任务 1 的任何改动）。

## 1. 已核实的基座真实事实

- 最新迁移前缀为子任务 1 新增的 `0132_preorder_visual_triage_results.sql`，子任务 2 新迁移前缀必须为 `0133_procurement_intel_sources.sql`，同步 `scripts/init-database.sql` 与 `functions/types/entities.ts`（含 `DatabaseTableRowMap`）。
- SSRF 与出站安全网关：
  - `assertSafeExternalUrl(urlStr, { allowLocalhost=false, allowPrivate=false, allowHttp=true })`（`functions/lib/hono/_shared/url-security.js`）返回 `URL` 对象，不安全抛 `BadRequestError`；传 `allowHttp: false` 可强制仅 HTTPS。
  - `buildSafeExternalFetchOptions({ timeoutMs, ...options })` 返回带 `redirect: 'manual'` 与 `AbortSignal.timeout` 的 fetch options。
  - `safeExternalFetch(url, { allowHttp, rejectRedirect, timeoutMs, maxResponseBytes, fetchImpl, signal, method, headers, body })` 与 `cancelResponseBodySafely(response)`（`functions/lib/net/safe-fetch.js`）是统一出站网关，内部即调用上述两个函数并自动处理 3xx 拦截和超限流取消。本任务所有外网抓取与搜索请求统一使用它（并在外部配置 URL 入库前显式调用 `assertSafeExternalUrl(url, { allowHttp: false })`）。
- AI 网关：
  - `functions/ai/provider-client.js` 导出 `callAI(messages, tools, env, { signal, modelIndex? })`：内部强制 `assertSafeExternalUrl` + `buildSafeExternalFetchOptions` + 模型计划执行器 `executeAIRequest`（默认 `AI_RETRY_MAX_RETRIES` 为 0，支持外部传入 `AbortSignal` 立即中止退避与在途请求）。返回 `{ choices: [{ message: { content } }], _meta: { model, ... } }`。
  - `executeAIRequest` 直接读取传入 `env` 的 `AI_API_KEY`、`AI_API_URL`、`AI_MODELS`/`AI_MODEL`；AI 凭据也可能保存在 D1 `SystemSettings`（加密存储），因此调用前必须先经 `createAIConfigService(db, env).resolveRuntimeEnv()`（`functions/services/AIConfigService.js`，内部自带 try/catch 回退不抛错）解析运行时配置 `runtimeEnv`，再以浅拷贝覆盖硬超时参数传给 `callAI`（**绝不修改或污染原 `env` 对象**）。
  - 发给外部 LLM 的 prompt **严禁包含内部采购成本 `cost_price`、`lastPurchasePrice` 或内部供应商机密底价**；只允许发送公开商品目录信息（商品名称、品牌、系列、品类、SKU、规格选项文本）和抓取到的公开网页正文切片。
- 采购基线与库存口径：
  - 在途采购量 SQL 口径（与 `PurchaseSuggestionRepository.findInTransitPurchaseQtyByVariantIds` 完全一致）：`purchase_order_items poi JOIN purchase_orders po`，条件 `po.status IN ('ordered', 'shipping')`，数量 `SUM(MAX(poi.quantity - poi.received_qty - poi.cancelled_qty, 0))`。
  - 未满足订单需求口径（与 `VariantDemandProjectionRepository` 一致）：`orders` `archived_at IS NULL AND status IN ('confirmed','production','shipping','arrived')` 的 `order_lines` 未发余量 `MAX(ol.ordered_qty - ol.cancelled_qty - ol.shipped_qty, 0)` 合计，并可查 `variant_demand_projection`（按变体单点查 `WHERE variant_id = ?`）。
  - 动销口径（与 `InventoryDashboardRepository.getTopMovingItems` 一致）：`inventory_events` 中 `event_type = 'order_shipment' AND quantity_delta < 0 AND occurred_at >= ?` 的 `SUM(ABS(quantity_delta))`；门店动销通过 `JOIN orders o ON o.id = ie.source_id`（先核实 `inventory_events.source_type` 与 `source_id` 对订单出库事件的实际写入值，若 `source_id` 非订单 ID 则改用 `order_shipments` 表关联 `orders` 的口径并在代码注释写明）计算指定门店 `o.store_id = ?` 的出库量。
  - 库存可用恒等式复用 `shared/utils/inventory-gap.js` 的 `computeInventoryGap`（B1 单一写入者口径），采购数量对齐复用 `shared/utils/purchase-order-constraints.js` 的 `getSuggestedOrderQuantity`。
- 权限：`buyer` 角色具备 `products:manage`（采购单与采购建议抽屉本身即要求 `products:manage`）。本任务接口统一挂载 `/api/manage/procurement-advice` 并要求 `requirePermission('products:manage')`（含行级门店参数 `storeId` 作用域防御）。这些接口展示的是数量基线与公开海外网页情报（不含内部成本底价，即便返回也不新增敏感内部成本字段）。
- 前端两个目标抽屉组件真实形态（与 PRD 初稿估算不同，已核实）：
  - `src/components/purchase-order/PurchaseOrderSuggestionsDrawer.vue`（199 行，基于 `Modal size="4xl"`）：展示建议数组 `suggestions`（每项含 `product_id`、`variant_id`、`product_name`、`sku`），**不是单一商品详情页**。因此通过 `:items` 传入多个候选商品规格，卡片内提供变体切换 `Select`（默认选中第一项）。
  - `src/components/purchase-order/PurchaseOrderDetailDrawer.vue`（289 行，基于 `OverlayScaffold layout="drawer" size="6xl"`）：`detail.items` 为采购明细行数组（含 `product_id`、`variant_id`、`snapshot_name`、`snapshot_sku` 或快照字段）。同样传 `:items` 并在卡片内切换查看对应规格的采购意见卡。
  - 两个组件都通过 props 接收 `t` 函数；新建意见卡组件内部直接用 `useI18n()` 读取 `purchaseOrder.advice.*` 词条即可独立自洽工作。

## 2. 数据库设计：`procurement_intel_sources`（迁移 `0133_` + `init-database.sql` + `entities.ts`）

```sql
CREATE TABLE IF NOT EXISTS procurement_intel_sources (
  id TEXT PRIMARY KEY,
  product_id TEXT REFERENCES products(id) ON DELETE CASCADE,
  brand TEXT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'ja', 'fr')),
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_procurement_intel_sources_enabled_product
  ON procurement_intel_sources(is_enabled, product_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_procurement_intel_sources_brand_enabled
  ON procurement_intel_sources(brand, is_enabled);
```

- TS Row 接口名 `ProcurementIntelSourceRow`（字段名 snake_case，`product_id`/`brand`/`notes` 为 `| null` 且不带 `?`，其余按 notnull/pk 对齐），在 `DatabaseTableRowMap` 登记 `procurement_intel_sources: ProcurementIntelSourceRow;`。
- 匹配规则（只返回 `is_enabled = 1` 源）：某源适用于目标商品当且仅当：
  - `product_id` 等于目标 `productId`（精确商品源，优先级最高）；或
  - `product_id IS NULL` 且（`brand` 为空 或 `LOWER(brand) = LOWER(目标 brand)`）（品牌级或通用买手平台源）。
  - SQL 排序精确商品源优先，再按 `sort_order ASC, created_at DESC`，硬 `LIMIT`（仓库上限 50 条，取前 10 条参与后续筛选）。

## 3. 纯计算模块 `shared/utils/procurement-baseline.js`（纯净，零 `functions`/`src` 依赖）

允许导入同目录 `./inventory-gap.js` 与 `./purchase-order-constraints.js`。导出：
- `SEASONAL_CATEGORY_PROFILES`（冻结映射对象）：季节分组 `light_summer`（轻薄夏装/亚麻/短袖/连衣裙/凉鞋等关键词）、`warm_winter`（羽绒服/羊毛/针织/大衣/夹克/靴/围巾等关键词）、`fragrance_gifting`（香水/香氛/蜡烛礼赠季 11–12 月微升）、`all_season`（默认全年 1.0）；每组含 `months`（1..12 系数映射，系数范围钳制 0.5~1.6）与 `keywords`（小写关键词数组）及中文 `label`。
- `resolveSeasonalityProfile({ month, category = '', name = '', brand = '' })` → `{ categoryGroup, label, factor, matchedKeyword, month }`（月份钳制 1..12，越界回退当前 UTC+8 月或由调用方传入有效月；优先按 `light_summer`、`warm_winter`、`fragrance_gifting` 顺序匹配首个命中关键词，未命中 `all_season`）。
- `computeProcurementBaseline(input)` → 纯函数返回完整确定性拆解（无任何随机数、Date.now 默认值由调用方传 `month`，测试确定性）：
  - 输入：`onHand`、`reserved`、`available`、`inTransitQty`、`totalDemand`、`sold30dGlobal`、`sold60dGlobal`、`sold30dStore`（可选 number|null）、`sold60dStore`（可选 number|null）、`month`（1..12）、`category`、`name`、`brand`、`leadTimeDays`（默认 7）、`targetCoverageDays`（默认 21）、`moq`（默认 1）、`orderStep`（默认 1）、`packSize`（默认 1）。
  - 计算规则（全部参数在 `breakdown` 中透明列出）：
    1. 全站混合日均动销 `globalDaily = (sold30dGlobal/30)*0.65 + (sold60dGlobal/60)*0.35`；
    2. 若传入有效门店动销（`sold30dStore != null || sold60dStore != null`），门店混合日均 `storeDaily = ((sold30dStore||0)/30)*0.65 + ((sold60dStore||0)/60)*0.35`，综合日销 `blendedDaily = globalDaily*0.4 + storeDaily*0.6`（`weightGlobal`/`weightStore` 记入 breakdown）；否则 `blendedDaily = globalDaily`；
    3. 有效目标覆盖天数 `effectiveCoverageDays = targetCoverageDays * factor`，安全库存缓冲天数 `safetyBufferDays = max(leadTimeDays, 1)`；
    4. 目标水位库存 `targetStockQty = ceil(blendedDaily * effectiveCoverageDays)`，`safetyStock = ceil(blendedDaily * safetyBufferDays * factor)`；
    5. 有效供给 `effectiveSupply = max(available, 0) + max(inTransitQty, 0)`；动销补货需求 `velocityReplenishmentNeed = max(ceil(targetStockQty) - effectiveSupply, 0)`（用未取整精确目标值 `blendedDaily * effectiveCoverageDays` 减供给后 `ceil` 更平滑：`max(ceil(blendedDaily * effectiveCoverageDays - effectiveSupply), 0)`，并在 breakdown 明确写出该公式）；
    6. 未满足订单净缺口复用 `computeInventoryGap({ onHand, reserved, totalDemand, inTransitQty })` 得 `available`、`grossShortage`、`netShortage`（`shortage`）；
    7. **防双扣原则**：`rawBaselineQty = max(velocityReplenishmentNeed, netShortage)`（取动销水位净补充与订单净缺口较大者而非相加，解释 `dominantDriver: 'velocity' | 'order_gap' | 'none'`）；当 `rawBaselineQty > 0` 时经 `getSuggestedOrderQuantity(rawBaselineQty, { moq, orderStep, packSize })` 得 `baselineQty`（MOQ/步长/箱规对齐），否则 `0`；
    8. 当前覆盖天数 `currentCoverageDays = blendedDaily > 0 ? Math.round((available / blendedDaily) * 10) / 10 : null`（无动销显式为 `null`，禁止 `Infinity` 序列化问题）。
  - 返回结构：`{ baselineQty, rawBaselineQty, safetyStock, targetCoverageDays: effectiveCoverageDays, baseTargetCoverageDays, currentCoverageDays, leadTimeDays, dominantDriver, onHand, reserved, available, inTransitQty, totalDemand, grossShortage, netShortage, shortage, effectiveSupply, seasonality: { month, categoryGroup, label, factor, matchedKeyword }, sales: { sold30dGlobal, sold60dGlobal, sold30dStore, sold60dStore, dailySales30Global, dailySales60Global, blendedDailySales }, breakdown: { formulaNotes: string[], components: { velocityReplenishmentNeed, orderNetGap, rawBaselineQty, suggestedBaselineQty, targetStockQty, safetyStock, effectiveSupply }, constraints: { moq, orderStep, packSize }, blendWeights } }`（`formulaNotes` 为中文可解释要点，前端直接展示并辅以 i18n 标签）。

## 4. 代码级溯源防幻觉纯模块 `shared/utils/procurement-intel.js`

纯函数、无 IO：
- 常量导出：`INTEL_SIGNAL_TYPES = ['new_arrival', 'promotion', 'stockout', 'price_anchor', 'trend', 'other']`、`INTEL_LANGUAGES = ['en', 'ja', 'fr']`、`INTEL_STATUSES = ['ok', 'degraded', 'unavailable']`。
- `normalizeProvenanceUrl(url)`：`new URL(String(url).trim())`，协议必须 `http:` 或 `https:`，清空 `hash` 后返回字符串（非法 URL 返回 `null`）。
- `buildAllowedSourceUrlSet(sourceUrls)` → `Set`（规范化后的允许 URL 字符串集合）。
- `validateIntelProvenance(rawItems, allowedUrlsSetOrArray, { sourceNameByUrl = {}, sourceLanguageByUrl = {}, fallbackLanguage = 'en' } = {})` → `{ items, droppedCount, droppedReasons: { reasonCode: count } }`：
  - 输入非数组 → 全部丢弃（若 `rawItems` 非 null/undefined 返回 `droppedCount: Array.isArray(rawItems) ? 0 : 1` 或上层单独处理解析失败；约定非数组直接返回 `{ items: [], droppedCount: Array.isArray(rawItems) ? 0 : 1, droppedReasons: { INVALID_LLM_PAYLOAD: 1 } }`）。
  - 每条 item 检查 `sourceUrl`：trim 后非空且 `normalizeProvenanceUrl` 非空，且规范化结果 **必须命中 `allowedSourceUrls` 集合**（精确属于本次真实抓取成功的 URL 集合，防编造域名、路径、子页面或 query 参数伪造来源）；不命中记 `UNVERIFIED_SOURCE_URL` 丢弃。
  - 命中的条目还要能通过基础协议/格式检查（`http:`/`https:` 由 `normalizeProvenanceUrl` 保证；`javascript:`、`data:`、内网地址字符串天然不命中抓取集合）。
  - 字段清洗：只保留字符串字段 `title`（必填非空，≤120 字，缺 title 时用 summary 前 40 字或丢弃记 `MISSING_TITLE`——定为缺 title 则丢弃 `MISSING_TITLE`）、`summary`（必填非空，≤400 字，缺失丢弃 `MISSING_SUMMARY`）、`signalType`（非白名单归 `'other'`）、`priceText`（可选字符串 ≤80 字，否则 `null`）、`discountText`（可选字符串 ≤80 字，否则 `null`）、`originalQuote`（可选原文关键短句摘录 ≤200 字，便于买手核对原文，否则 `null`）。
  - **防幻觉强化**：`sourceName` 和 `language` 不信任 LLM 自述！强制从 `sourceNameByUrl[normalizedUrl]` / `sourceLanguageByUrl[normalizedUrl]` 查真实来源配置填入（查不到回退 `fallbackLanguage`），`sourceUrl` 输出该次真实抓取的规范 URL 字符串。
  - 最多保留前 `12` 条通过校验的结果。
- `buildProcurementIntelCacheKey({ productId, variantId, sourceHash })` → 纯字符串 key `procure:advice:intel:v1:${productId}:${variantId || 'all'}:${sourceHash}`（纯函数可单测）。

## 5. 外网抓取与搜索适配器 `functions/services/procurement-intel/`

新建 `intel-source-fetcher.js`（纯 ESM `.js`）：
- `htmlToBoundedText(html, maxChars = 6000)`：纯 JS 剥离 `<script>`/`<style>`/`<noscript>`/`<svg>`/`<head>` 块与标签、解码常见 HTML 实体、压缩空白、截断至 `maxChars`。
- `fetchIntelSourcePage({ url, language = 'en', timeoutMs = 4500, maxResponseBytes = 2 * 1024 * 1024, maxTextChars = 6000, fetchImpl = fetch })`：
  - 先 `assertSafeExternalUrl(url, { allowHttp: false })`（拦截私网/IP 字面量/单标签/userinfo/非 HTTPS）。
  - 调 `safeExternalFetch(validated.toString(), { method: 'GET', allowHttp: false, rejectRedirect: true, timeoutMs, maxResponseBytes, headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.5,*/*;q=0.1', 'Accept-Language': `${language};q=1.0,en;q=0.5` }, fetchImpl })`（它内部再次执行 `assertSafeExternalUrl` + `buildSafeExternalFetchOptions` 并强制 `redirect: 'manual'`）。
  - 非 2xx 响应：先 `await cancelResponseBodySafely(response)`，返回 `{ ok: false, url: validated.toString(), reasonCode: status ? 'HTTP_' + status : 'FETCH_FAILED' }`。
  - `content-type` 若存在且不含 `text/html`、`application/xhtml`、`text/plain`：`cancelResponseBodySafely` 后返回 `{ ok: false, reasonCode: 'UNSUPPORTED_CONTENT_TYPE' }`。
  - 正文有界读取（防无 Content-Length 大响应 OOM）：若 `response.body?.getReader` 可用，按 `Uint8Array` 块累计字节至 `maxResponseBytes` 上限，超限立即 `reader.cancel()` 并返回 `{ ok: false, reasonCode: 'PAGE_TOO_LARGE' }`（用 `TextDecoder` 解码）；否则回退 `await response.text()` 并截断。捕获异常时尽力取消流，返回 `{ ok: false, reasonCode: 'FETCH_ABORTED_OR_TIMEOUT' }`（区分 abort/timeout 与网络错误可用 `err?.name === 'AbortError' || err?.name === 'TimeoutError'` 给 `FETCH_TIMEOUT`）。
  - 成功返回 `{ ok: true, url: validated.toString(), language, text: htmlToBoundedText(...), textLength }`。
- `createProcurementSearchProvider(env = {}, deps = {})`（可插拔适配器）：
  - 从 `env.PROCUREMENT_INTEL_SEARCH_PROVIDER` 读取提供方：`none`（默认）/ `'brave'` / `'tavily'`（大小写不敏感；未知值视同未配置 `'none'`）。
  - `isConfigured()`：`provider !== 'none'` 且 `Boolean(env.PROCUREMENT_INTEL_SEARCH_API_KEY)` 非空。
  - `getProviderName()`、`async search({ query, language = 'en', limit = 3 })`：
    - `brave`：固定默认端点 `https://api.search.brave.com/res/v1/web/search`（允许 `env.PROCUREMENT_INTEL_SEARCH_API_URL` 覆盖但必须通过 `assertSafeExternalUrl(..., { allowHttp: false })`），`safeExternalFetch` GET 带 header `X-Subscription-Token`，超时 `timeoutMs = 4000`；解析 JSON `.web.results[].url`。
    - `tavily`：默认端点 `https://api.tavily.com/search`（同样支持 `PROCUREMENT_INTEL_SEARCH_API_URL` 覆盖并 SSRF 校验），POST JSON `{ query, max_results: limit, search_depth: 'basic' }`，header `Authorization: Bearer <API_KEY>` 与 `Content-Type: application/json`；解析 `.results[].url`。
    - 返回的候选 URL 逐条经 `assertSafeExternalUrl(url, { allowHttp: false })` 过滤（非法/内网/非 HTTPS 直接丢弃）并去重、截断至 `limit`（上限 3）。
    - 任何网络错误、超时、非 2xx、JSON 解析失败均在 `search` 内部捕获并返回 `{ ok: false, urls: [], reasonCode }` 或由上层捕获返回 `{ attempted: true, ok: false, urls: [], reasonCode }`（不向外抛异常！）；搜索成功返回 `{ attempted: true, ok: true, urls: [...], provider }`。未配置时返回 `{ attempted: false, ok: false, urls: [], provider: 'none' }`。

## 6. 后端编排服务 `ProcurementAdviceService` 与 KV 缓存契约

新建 `functions/services/ProcurementAdviceService.js`（构造函数 `(db, deps = {})`，`deps.env`、`deps.fetchImpl`、`deps.now`、`deps.searchProvider`、`deps.aiCaller`、`deps.configServiceFactory`、`deps.kv` 支持测试注入，生产默认走真实实现；绝不使用模块级跨请求 Promise 缓存）：

方法 `async getAdvice({ productId = null, variantId = null, storeId = null, refresh = false } = {})`：
1. **解析目标变体与商品**：
   - 若传 `variantId`：查 `product_variants pv JOIN products p` 取 `pv.id, pv.product_id, pv.sku, pv.moq, pv.order_step, pv.pack_size, pv.status, pv.options_values, p.name, p.brand, p.series, p.category`（若同时传 `productId` 且不一致 → 400 `BadRequestError`；变体不存在 → 404 `NotFoundError`）。
   - 若只传 `productId`：校验商品存在（不存在 404），选该商品一个活跃变体作为代表规格（`status='active'` 按 `created_at ASC LIMIT 1`；若该商品无变体，则用 `product_variants` 全空 + `product.stock` 不存在场景安全降级：以 `variantId = null` 计算商品级基线，`onHand` 取 `inventory_balances`/`product_variants` 聚合或 0）。建议实现：优先变体级；`variantId = null` 时也支持商品级查询（对 `product_variants` 该商品所有变体聚合 `SUM` 现货/预留/在途与销量，单条 SQL 聚合，避免逐变体循环查询！）。为简洁稳健，内部统一按变体集合（1 个或该商品前 20 个活跃变体）用 `json_each(?)` 聚合求和计算基线数值，`target.variantId` 取代表变体 ID。
2. **内部基线数据采集（D1 查询全部有硬 LIMIT / 精确变体集合过滤，且只查 `no such table`/`no such column` 缺表降级，其他错误抛错给全局处理或在外层 try/catch 安全降级——注意本接口主基线失败应正常报错 5xx？不，PRD 说外部情报绝不抛 5xx 阻塞审批；基线查询本身用真实 D1 正常查询，若缺表仅最小 mock 环境降级）**：
   - 现货：`inventory_balances` LEFT JOIN `product_variants`（`on_hand`/`reserved`/`available`，`COALESCE` 回退 `stock_quantity`），`SUM` 聚合变体集合。
   - 在途采购：`poi JOIN po`，`po.status IN ('ordered', 'shipping')`、变体集合过滤、`SUM(MAX(quantity - received_qty - cancelled_qty, 0))`。
   - 未满足订单需求：`order_lines JOIN orders`，`o.archived_at IS NULL AND o.status IN ('confirmed','production','shipping','arrived')`、变体集合过滤、`SUM(MAX(ol.ordered_qty - ol.cancelled_qty - ol.shipped_qty, 0))`（并查 `variant_demand_projection` 单变体精确值作为优先真源：`SELECT total_demand FROM variant_demand_projection WHERE variant_id = ?` —— 单变体时优先用该投影值，商品多规格汇总时查 `WHERE variant_id IN (json_each)` `SUM(total_demand)`，保证与现有采购建议完全一致；若行不存在则回退上面 `order_lines` SUM）。
   - 动销（全站与可选门店）：`inventory_events` `event_type = 'order_shipment' AND quantity_delta < 0 AND occurred_at >= ?` 按 30 天/60 天 cutoff 聚合 `SUM(ABS(quantity_delta))`（变体集合过滤；用一条 SQL 条件聚合 `SUM(CASE WHEN ie.occurred_at >= ? THEN ABS(ie.quantity_delta) ELSE 0 END)` 同时算 30d 与 60d，避免重复扫描！绑定参数 `cutoff60, cutoff30` 共 2 个 + 变体 json 参数）。
   - 门店动销：先核实 `inventory_events` 出库事件的 `source_id` 是否对应 `orders.id`（查 `inventory-write-statements.js` 或 `OrderLineFulfillmentService` 中 `order_shipment` 事件写入的 `source_type`/`source_id`）：若确认 `source_id = order_id`，用 `JOIN orders o ON o.id = ie.source_id AND o.archived_at IS NULL` 加 `o.store_id = ?` 过滤（`EXPLAIN QUERY PLAN` 在 `scripts/init-database.sql` 库上验证不扫全表 `inventory_events`，用 `idx` 索引；若无合适索引，改用 `order_shipments` 关联 `orders` 或带时间范围 + LIMIT 的安全索引扫描，严禁全表扫 `inventory_events`！）。若发现 `source_id` 不对应 `orders.id`，直接改查 `order_shipments` 表（含 `variant_id, quantity, order_id, created_at, action_type` —— 先读 `order_shipments` 建表结构确认字段名与 action_type 含义）。
   - `leadTimeDays`：读 `SystemSettings` `procurement.default_lead_time_days`（与子任务 1 同键，默认 7 天，钳制 1..90）。`targetCoverageDays`：读 `SystemSettings` `procurement.target_coverage_days`（默认 21 天，钳制 7..120）。
   - 调 `computeProcurementBaseline` 得到 `baseline`。
3. **海外情报（混合采集 + 溯源硬校验 + KV 缓存 + 全静默降级）**：
   - 读取匹配启用的 `procurement_intel_sources`（上限取前 3 条，每语言标签保留）。
   - 外部搜索补充：若 `searchProvider.isConfigured()`，生成查询词 `${brand || ''} ${productName || ''} (new arrivals OR sale OR discount OR stock)` 的语言限定搜索（如 `language` 优先 `'en'`，或针对日/法源各查一次？简单起见用英文主查询一次 `limit: 3`），尝试补充最多 `MAX_SEARCH_URLS = 2` 个未与白名单重复的合法 URL（来源名标记 `${searchProvider.getProviderName()} search`，语言标 `'en'`）。搜索失败静默记录 `searchFailed: true`，不阻塞后续白名单抓取。
   - 若没有启用白名单源且搜索不可用/未配置或未搜到任何 URL → 直接返回 `intelStatus: 'unavailable'`、`items: []`、`reasonCode: 'NO_ENABLED_SOURCES'`（并仍返回完整 `baseline`），不发 LLM 请求、不写缓存。
   - 并发抓取队列中全部候选 URL（上限 `MAX_FETCH_URLS = 4` 个：前 3 白名单 + 最多 2 搜索去重后合计截断到 4），每个 URL 独立 4.5s 超时（`Promise.all` 并发，总抓取墙钟 ≈ 4.5s）。构造 `fetchedPages`（仅 `ok: true` 且 `text` 非空者）与 `fetchFailures`。
   - KV 缓存（绑定 `env.AI_KV || env.KV` 或注入 `deps.kv`）：
     - `sourceHash` = 对「排序后的候选 URL 列表 + 对应语言 + LLM 模型标识 `runtimeEnv.AI_MODELS || runtimeEnv.AI_MODEL`（非密钥！）+ 基线目标 productId/variantId」做 SHA-256 hex（`crypto.subtle.digest`）。
     - `cacheKey = buildProcurementIntelCacheKey({ productId, variantId: effectiveVariantId, sourceHash })`，TTL `21600` 秒（6h）。
     - `refresh !== true` 且 KV 可用时先读 `kv.get(cacheKey)`：命中合法 JSON 且含 `intelStatus` 字段 → **再做一次防御性溯源复核**（用缓存里记录的 `sourceUrls` 校验缓存 `items` 的 `sourceUrl` 是否仍全部命中，丢弃不合法条目防缓存污染）→ 返回缓存结果（`intel.cacheHit = true`，保留原 `intelStatus`）。KV 读写任何异常均 try/catch 静默忽略（**绝不缓存 transient 异常或 `unavailable` 结果**）。
     - 注意顺序：应先做 KV 读（命中就直接返回，省掉外网抓取与 LLM 费用！）还是先抓白名单 URL 再算 hash？候选源 URL 列表来自 D1 白名单与已配置的搜索源配置，不依赖实时抓取结果即可确定——所以 `sourceHash` 基于「候选 URL 列表（白名单 URL + 若启用搜索可暂不把搜索动态 URL 纳入 key，改为白名单 URL + search provider name）+ modelId」计算，这样**缓存命中时无需先抓外网就能直接返回**！搜索补充的 URL 只有在缓存未命中且真正执行搜索+抓取时才产生，其返回结果中每条 item 的 `sourceUrl` 仍严格限定在**当次真实抓取成功 URL 集合**内校验；写入 KV 时同时存 `sourceUrls`（当次真实抓取成功的 URL 列表），KV 命中时用 `sourceUrls` 复核 `items` 的 `sourceUrl ∈ sourceUrls` —— 缓存命中防幻觉复核同样严密成立！采用这个更省外部请求与 AI 费用的方案。
   - 抓取后若 `fetchedPages.length === 0` → 返回 `intelStatus: 'unavailable'`、`items: []`、`reasonCode: 'ALL_SOURCES_UNREACHABLE'`、`sourcesChecked`、`sourcesFailed`、`sourceUrls: []`（不写 KV 缓存）。
   - 检查 LLM 运行时配置：经 `createAIConfigService(db, env).resolveRuntimeEnv()` 取 `runtimeEnv`，若 `!(runtimeEnv.AI_API_KEY && runtimeEnv.AI_API_URL && (runtimeEnv.AI_MODELS || runtimeEnv.AI_MODEL))` → 返回 `intelStatus: 'unavailable'`、`reasonCode: 'AI_NOT_CONFIGURED'`、`items: []`（附已抓到的 `sourceUrls` 供透明展示，不报错）。
   - 调 LLM（注入 `deps.aiCaller` 默认可指向 `(messages, envArg, signal) => callAI(messages, [], envArg, { signal })`）：
     - 构造 `llmEnv = { ...runtimeEnv, AI_REQUEST_TIMEOUT_MS: String(LLM_TIMEOUT_MS), AI_RETRY_MAX_RETRIES: '0' }`（`LLM_TIMEOUT_MS` 默认 `9000`，可用 `env.PROCUREMENT_INTEL_LLM_TIMEOUT_MS` 覆盖并在 `env-schema.js` 注册，钳制 1000..15000）。
     - 自建 `AbortController` + `timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS)`，`try { await aiCaller(messages, llmEnv, controller.signal) } catch (err) { ... 捕获全部错误返回降级，绝不外抛 } finally { clearTimeout(timer) }`。
     - 错误分类 `reasonCode`：abort/超时错误 → `'LLM_TIMEOUT'`；`err?.code === 'AI_CONFIG_MISSING'` → `'AI_NOT_CONFIGURED'`；其它 → `'LLM_REQUEST_FAILED'`。均返回 `intelStatus: 'unavailable'`、`items: []`（不写 KV）。
     - 解析 `content = res?.choices?.[0]?.message?.content || ''`：提取 JSON（支持裸数组、`{"items":[...]}` 或 ```json 围栏），解析失败 → `intelStatus: 'unavailable'`、`reasonCode: 'LLM_PARSE_FAILED'`、`items: []`（不写 KV）。
     - 调 `validateIntelProvenance(parsedItems, fetchedUrlSet, { sourceNameByUrl, sourceLanguageByUrl, fallbackLanguage })` 做代码级硬校验：
       - 若 `validItems.length === 0`：返回 `intelStatus: 'unavailable'`、`items: []`、`reasonCode: droppedCount > 0 ? 'NO_VERIFIED_SOURCES' : 'NO_SIGNAL_EXTRACTED'`、`provenanceDroppedCount: droppedCount`（`droppedCount > 0` 体现幻觉链接被拦截！不写 KV，或极短 TTL 不写更稳——统一不缓存非 ok/degraded）。
       - 若 `validItems.length > 0`：判定 `intelStatus` —— 若 `fetchFailures.length > 0 || provenanceDroppedCount > 0 || searchFailed` → `'degraded'`，否则 `'ok'`；`reasonCode` 对应首个原因（如 `'PARTIAL_SOURCE_FETCH_FAILED'`、`'PROVENANCE_FILTERED'`）或 `null`。写 KV（`kv.put(cacheKey, JSON.stringify({ ...payload, sourceUrls: fetchedUrls }), { expirationTtl: 21600 })` 在 try/catch 中）。
   - **顶层兜底**：`getAdvice` 内部「海外情报」整段（除目标商品/基线本身外）包一层最外层 `try/catch` —— 任何未预料的异常都静默捕获并返回 `baseline` + `intel: { intelStatus: 'unavailable', items: [], reasonCode: 'INTEL_INTERNAL_DEGRADED', ... }`，**绝不因情报异常让接口 5xx 阻塞采购审批**。`console.warn` 只打印脱敏的 `reasonCode` 与计数（严禁打印 `AI_API_KEY` 或完整上游响应体）。

### 接口层 `functions/lib/hono/routes/manage/procurement-advice.js`（挂载 `app.route('/api/manage/procurement-advice', ...)`）

全部路由 `app.use('*', requirePermission('products:manage'))`（GET 与写路由都要 `products:manage`，buyer 拥有该权限）。

1. 只读意见卡查询（**GET，非写路由无需 auditRouteDeclarations，但仍校验参数与权限**）：
   - `GET /api/manage/procurement-advice?productId=&variantId=&storeId=&refresh=`
   - Zod `query` 校验：`variantId`/`productId` 至少一个非空（`superRefine`），`storeId` 可选，`refresh` 接受 `'1'`/`'true'` 布尔归一。
   - 若传 `storeId` 且当前 `dataScope.mode !== 'global'` → `assertStoreInScope(scope, storeId)` 校验门店作用域。
   - 响应 `{ success: true, data: { target, baseline, intel } }`（`intel` 内含 `intelStatus`）。
2. 白名单关注源管理 CRUD（写路由严格声明 `auditRouteDeclarations` + handler 内 `scheduleAuditEvent` 字面量四元组一致）：
   - `GET /sources`：`page`、`limit`（≤100 默认 50）、`isEnabled`、`productId`、`language` 可选过滤；`limit` + `COUNT` 有界查询。
   - `POST /sources`：Zod 校验 `{ productId?, brand?, name(1..120), url(1..2048), language('en'|'ja'|'fr' 默认 'en'), isEnabled(0|1 默认 1), sortOrder(int 默认 0), notes?(≤500) }`；入库前 `assertSafeExternalUrl(url, { allowHttp: false })`（私网/http/内网域名直接 400 拒绝写入白名单）；生成 UUID、写时间戳；审计 `domain: 'procurement-advice'`、`action: 'procurement_intel.source.create'`、`severity: 'normal'`、`targetType: 'procurement_intel_source'`。
   - `PUT /sources/:sourceId`：部分更新（同上字段 optional），白名单字段更新，URL 变更或存在时再次 `assertSafeExternalUrl(..., { allowHttp: false })`；不存在 404；审计 `action: 'procurement_intel.source.update'`（其余四元组同上）。
   - `DELETE /sources/:sourceId`：删除，不存在 404；审计 `action: 'procurement_intel.source.delete'`（`severity: 'normal'`、`targetType: 'procurement_intel_source'`、`domain: 'procurement-advice'`）。

## 7. 环境变量注册（`env-schema.js` + `.dev.vars.example`，严禁入 `wrangler.toml [vars]` 放 Secret）

在 `env-schema.js` 中：
- 公开可选配置（`optionalString` / `intString`）：
  - `PROCUREMENT_INTEL_SEARCH_PROVIDER: optionalString('none')`（`none` / `brave` / `tavily`）
  - `PROCUREMENT_INTEL_SEARCH_API_URL: optionalString('')`（自定义搜索 API 端点覆盖，须过 SSRF）
  - `PROCUREMENT_INTEL_FETCH_TIMEOUT_MS: intString(4500, { min: 500, max: 10000 })`
  - `PROCUREMENT_INTEL_LLM_TIMEOUT_MS: intString(9000, { min: 1000, max: 15000 })`
  - `PROCUREMENT_INTEL_CACHE_TTL_SECONDS: intString(21600, { min: 60, max: 86400 })`
- Secret（加入 `ENV_SECRET_KEYS` 数组 + `z.string().optional()` 字段定义位置遵循文件既有 secret schema 写法——读文件确认 secret 字段如何并入 schema）：
  - `PROCUREMENT_INTEL_SEARCH_API_KEY`（严禁加入 `wrangler.toml [vars]`）
- `.dev.vars.example` 补充上述配置注释示例（`PROCUREMENT_INTEL_SEARCH_API_KEY=""` 可放空占位与 `VISUAL_EMBEDDING_API_KEY=""` 风格一致，确认 `env-schema.test.js` 对 `.dev.vars.example` 无强制约束后运行该测试验证）。

## 8. 前端契约与 UI（只读、可折叠、清晰区分基线与情报、带溯源链接）

- `src/utils/constants.ts` 新增（放在 `MANAGE_PREORDER_TRIAGE_*` 附近，只追加不改动已有行）：
  - `MANAGE_PROCUREMENT_ADVICE: '/api/manage/procurement-advice'`
  - `MANAGE_PROCUREMENT_INTEL_SOURCES: '/api/manage/procurement-advice/sources'`
- 新建只读组件 `src/components/purchase-order/ProcurementAdviceCard.vue`（纯 JS `<script setup>`，无 TS 语法）：
  - Props：
    - `items: { type: Array, default: () => [] }`（元素 `{ productId, variantId, name, sku }`，任一非空 `productId` 或 `variantId` 即可）
    - `defaultCollapsed: { type: Boolean, default: false }`
    - `title: { type: String, default: '' }`
  - Emits：无（纯只读，不改变采购审批状态）。
  - 行为：
    - 组件内 `useI18n()`（`t`）与 `useRequestAdapters().requestAuth` 请求 `GET API.MANAGE_PROCUREMENT_ADVICE?productId=...&variantId=...`（`requestAuth` 非 2xx 抛 `AppError`，兼容 `res.json` 或直接对象）。
    - 当 `items` 有 ≥2 项时顶部显示规格切换器（`Select` 原语，`options` 为 `{ value: String(index), label: ... }` 绑定当前选中索引，避免 variantId 重复或 null 作 key 冲突）切换查看不同规格的采购意见卡；请求带单调递增序号防乱序覆盖，卸载/`items` 变化清理 `AbortController`。
    - 头部栏：标题「动态采购意见卡」+ 折叠/展开按钮（`AppButton variant="ghost" size="sm"`，点击切换本地 `collapsed` ref，`data-testid="procurement-advice-toggle"`，折叠时隐藏正文只留头部）+ 右上角「刷新」按钮（`AppButton size="sm" variant="surface"`，带 `refresh=1` 强制绕过 KV 重算，`loading` 绑定）。
    - 加载态：骨架/轻量 spinner（`data-testid="procurement-advice-loading"`）。
    - 接口请求失败（如 403/网络错误）：卡片内非阻断提示 + 重试按钮（**绝不向父抽屉抛错或影响审批表单**）。
    - **区块 A：确定性基线算账（`baseline`）**：
      - 4 格核心指标卡：建议采购基线量 `baselineQty`（若 `baselineQty !== rawBaselineQty` 小字注明经 MOQ/步长对齐前 `rawBaselineQty`）、安全库存 `safetyStock`、当前现货覆盖天数（`currentCoverageDays != null` 显示 `${currentCoverageDays} 天`，`null` 显示「无动销 / ∞」）、当前净缺口 `shortage` / 在途 `inTransitQty`。
      - 展开明细小表/列表：近 30/60 天全站与门店销量及混合日销 `blendedDailySales`（保留 2 位小数）、现货 `available`（`onHand`/`reserved`）、在途 `inTransitQty`、未满足需求 `totalDemand`、季节标签与系数（如「冬季保暖季 · 系数 1.25」）、约束参数（MOQ/步长/箱规），以及 `breakdown.formulaNotes` 要点列表（或本地 i18n 渲染关键要点）。标注「纯代码确定性计算 · 零大模型」。
    - **区块 B：海外跨语种一手情报（`intel`）**：
      - `intel.intelStatus === 'ok'`：显示「实时海外情报（已校验原文溯源）」（若 `intel.cacheHit` 附「6h 缓存」标签）。
      - `intel.intelStatus === 'degraded'`：显示黄色提示条「部分情报源或溯源校验降级」（可注明丢弃条数 `provenanceDroppedCount` 或 `reasonCode` 对应文案），仍展示 `items` 中已通过校验的情报。
      - `intel.intelStatus === 'unavailable'`：显示灰色/中性提示条「海外情报暂不可用，已静默降级为内部确定性基线」（按 `intel.reasonCode` 映射 i18n 说明，如未配置关注源、AI 未配置、抓取不可达、模型超时等），不显示报错弹窗、不影响上方基线。
      - 情报列表 `items`：每条卡片显示 `signalType` 徽标（主推上新/折扣促销/断码缺货/价格锚点/流行趋势/其他，i18n 标签）、语言标签（EN/JA/FR）、`title`、`summary`、`priceText` / `discountText`（若有）、`originalQuote`（若有，小字引用块）。
      - **溯源链接**：每条情报底部显示「查看原文来源：{item.sourceName}」——**点击必须调用 `openInNewTab(item.sourceUrl)`（从 `@/utils/browser` 导入）**，不得直接拼 `<a target="_blank">` 不带 noopener（或两者结合：用 `AppButton` / 可点击元素 `@click="openInNewTab(item.sourceUrl)"`，`openInNewTab` 自带协议白名单与 `noopener,noreferrer`）。卡片底部透明展示「本次核验来源 N 个 · 溯源拦截丢弃 M 条」（`sourceUrls.length` 与 `provenanceDroppedCount`），直观体现代码级防幻觉。
  - 严格 Design System：仅 `AppButton`/`AppIcon`/`Select`/`AppCard` 等基础组件，**禁原生 `<button>`/`<select>`/`<svg>`/`<input>`**，禁 `fixed z-50` 浮层，全部用语义 token。
- 嵌入位置（改动最小化，勿动抽屉其他逻辑）：
  - `PurchaseOrderDetailDrawer.vue`：在 `<PurchaseOrderDetailSummary ... />` 之后（第 79 行后）插入 `<ProcurementAdviceCard :items="adviceItems" />`，script 中 import 组件并新增 computed `adviceItems`：将 `props.detail?.items` 映射为 `{ productId: item.product_id || item.productId || null, variantId: item.variant_id || item.variantId || null, name: item.snapshot_name || item.product_name || item.name || '', sku: item.snapshot_sku || item.sku || '' }` 并过滤掉 `productId` 与 `variantId` 均为空的行。
  - `PurchaseOrderSuggestionsDrawer.vue`：在建议汇总卡片之后、建议列表之前（或在列表下方——放在汇总卡片下方、列表上方即可，若 `suggestions.length === 0` 也可不显示）插入 `<ProcurementAdviceCard :items="adviceItems" />`，映射 `props.suggestions` 同上。
  - 注意两个文件既有单测可能浅挂载或未 mock 子组件：保证卡片在 `items` 为空时内部不发起请求、不抛异常，所有请求错误内部捕获。
- i18n：在 `src/locales/zh-CN/purchaseOrder.js` 与 `src/locales/en/purchaseOrder.js` 顶层 `default` 对象内同步新增 `advice: { ... }` 子树（**两个文件键树与插值占位符 100% 对称**，通过 `pnpm qa:check-i18n` 与 `locale-parity.test.js`）。

## 9. 验收标准（DoD）

- [x] 迁移 `0133_procurement_intel_sources.sql` + `init-database.sql` + `entities.ts` 一致，通过 `init-database-bootstrap-consistency.test.js`、本地 `wrangler d1 migrations apply DB --local` 实测（4 commands 成功）、`db:migrations:check-prefix`、`qa:check-db-guardrails`。
- [x] 基线算法单测：30/60 天动销加权、门店混合权重、季节系数匹配与未知品类 1.0 兜底、现货/预留/在途/未满足需求防双扣（`max` 而非相加）、MOQ/步长/箱规对齐、无动销 `currentCoverageDays = null` 且 `baselineQty` 不为负。
- [x] 溯源防幻觉测试：LLM 混入编造 URL、未抓取子页面、内网/`javascript:` URL、空 `sourceUrl` 或缺字段时全部丢弃并计数 `provenanceDroppedCount`；`sourceName` 强制使用代码真实来源名而非 LLM 自述；全部伪造时 `intelStatus = 'unavailable'` 且不写 KV。
- [x] SSRF 与降级测试：`http://127.0.0.1`、`http://169.254.169.254`、`http://localhost`、带 userinfo URL 在配置入库或抓取前拦截；3xx 重定向不跟随；抓取全部失败/LLM 未配置/LLM 超时/LLM 抛错时接口仍返回 200 + 完整 `baseline` + `intelStatus: 'unavailable'`；KV 命中时 0 次外部抓取与 LLM 调用且通过缓存溯源复核（含缓存投毒丢弃实测）；`refresh=1` 强制重算。
- [x] 权限测试：无 `products:manage` 角色访问 401/403；buyer（具 `products:manage`）正常访问；CRUD 写路由审计四元组与声明一致并落 `audit_logs`。
- [x] `pnpm lint`、`pnpm typecheck:frontend`、`npx tsc --noEmit -p tsconfig.backend.json`、`pnpm qa:all`、`pnpm test:audit`、`pnpm build` 通过；`pnpm test:unit:run` 4929 通过，仅 2 个已知 `HEAD` 基线失败（`wave2-catalog-media` 与 `wave2-db-cache-sota`），零新增失败。
- [x] 不改动子任务 1 已交付文件的行为（仅 `app.js` 追加一行路由挂载、`entities.ts` 与 `init-database.sql` 追加新表、`constants.ts` 追加常量、`env-schema.js` 追加键）；不执行远端操作或 `git commit`。

## Out of Scope

- 不对第三方搜索引擎内置密钥（仅适配器 + 环境变量）。
- 远端 D1 迁移与 Pages 部署；子任务 3 的 HITL 工具链（下一个子任务再做）。
- 前端关注源配置管理页面（后端 CRUD API 已就绪，UI 卡片严格只读）。
