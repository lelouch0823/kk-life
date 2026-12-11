# Sales Visual Search (Zero-Overage R2 Int8 + Workers AI) Implementation Plan

> **Architecture Spec**: [docs/design/visual-search-and-zero-overage-architecture.md](../design/visual-search-and-zero-overage-architecture.md)

**Goal:** 为 B1OCK Index 销售端上线「拍照 / 以图搜图」完整能力，采用 **R2 单文件 Int8 精确向量快照（0 Vectorize 费用）+ Cloudflare Workers AI `@cf/google/embeddinggemma-2`（512d）+ D1 原子日配额硬熔断（75% 免费红线 fail-closed）**，确保长期零超额付费并保留高精度外部模型与 VLM 精排演进位。

**Architecture:** 复用本仓既有 Hono API、D1 原子 `changes()=1` CAS、R2 存储、KV 缓存、Durable Outbox 与 `SalesSearchView`/`SalesFilterDrawer` 筛选链路。全库 ~2,699 张图量化为 ~1.32 MB `KKVS` 二进制文件存于 R2 私有前缀并在 Edge 缓存，查询端经前端 Canvas 框选压缩后由后端完成魔数校验 → `SHA-256` 向量缓存 → D1 原子配额硬熔断 → Embedding → Int8 精确余弦检索 → `ProductRepository` 非卖品隔离与叠加筛选。

**Tech Stack:** Pure ESM `.js` (Cloudflare Pages Functions / Hono / D1 / R2 / KV / Workers AI), Vue 3.5 `<script setup>` + TypeScript helpers + Tailwind v4 + Vitest.

---

## Task 1: Pure Vector Codec & Exact Top-K Matcher (`shared/utils/visual-vector.js`)

**Files:**
- Create: `shared/utils/visual-vector.js`
- Test: `src/utils/__tests__/visual-vector.test.js`

**Deliverables:**
- `detectImageMimeFromMagicBytes(bytes)` — 严格校验 JPEG / PNG / WebP 魔数，阻断伪造 SVG/HTML。
- `quantizeUnitVectorToInt8(floatVec)` — L2 归一化 + `[-127, 127]` 对称量化。
- `encodeVisualSnapshot(rows, { model, dimensions })` / `decodeVisualSnapshot(arrayBuffer)` — `KKVS` v1 24B 帧头 + Int8 矩阵 + UTF-8 Manifest 编解码。
- `searchVisualSnapshot(snapshot, queryInt8, { limit })` — 全量精确 Int8 点积扫描，按 `productId` 归并多图取最高分（主图微弱平分权重 `+0.005`）并映射 `high`/`medium`/`low` 匹配分档。

**Verification:** `pnpm vitest run src/utils/__tests__/visual-vector.test.js`

---

## Task 2: D1 Migration `0113` & Atomic Zero-Overage Quota Guard

**Files:**
- Create: `migrations/0113_visual_search_index.sql`
- Modify: `scripts/init-database.sql`
- Modify: `functions/types/entities.ts`
- Create: `functions/services/visual-search/config.js`
- Create: `functions/services/visual-search/quota-guard.js`
- Test: `functions/services/visual-search/__tests__/quota-guard.test.js`

**Deliverables:**
- `product_image_embeddings`、`visual_search_snapshots`、`visual_search_quota` 三张幂等表与索引，与 `scripts/init-database.sql` 100% 同步。
- `resolveVisualSearchConfig(env)` — 强制下限/上限安全钳制（默认 `dailyNeuronCap = 7500`，严禁突破 `9000`；默认 `onlineShare = 0.7`）。
- `VisualSearchQuotaGuard` — 按 UTC 自然日分别锁定 `online`/`backfill` 子池及 `total` 总池，单次 D1 `batch` 原子条件更新 + `changes()=1` 断言（失败即回滚并抛出 429 熔断错误），触达 80% 时仅发 1 次预警标记。

**Verification:** `pnpm db:migrations:check-prefix && pnpm vitest run scripts/__tests__/init-database-bootstrap-consistency.test.js functions/services/visual-search/__tests__/quota-guard.test.js`

---

## Task 3: Pluggable Embedding Provider, R2 Snapshot Store & VisualSearchService

**Files:**
- Create: `functions/services/visual-search/embedding-provider.js`
- Create: `functions/services/visual-search/r2-index-store.js`
- Create: `functions/services/visual-search/VisualSearchService.js`
- Test: `functions/services/visual-search/__tests__/visual-search-service.test.js`

**Deliverables:**
- `createImageEmbeddingProvider(config, env)` — 默认 Workers AI `@cf/google/embeddinggemma-2`（base64 data URI + `dimensions`），预留 `dashscope` / `gemini` 外部适配器（走 `assertSafeExternalUrl` + 超时控制）。
- `R2VisualIndexStore` — 读写 `internal/visual-index/v1/<snapshotId>.bin`，带 Edge `caches.default` 不可变缓存、原子发布新快照与自动回收 2 代之前的旧快照。
- `VisualSearchService` — 完整在线编排（开关校验 → 魔数与 ≤1.5MB 校验 → `SHA-256` KV 7 天向量缓存 → D1 原子配额预扣 → 向量编码 → R2 精确匹配 → `ProductRepository` 批量详情与叠加筛选 + 严格 `excludeBoutiqueVm: true`）以及增量编码/快照打包方法。

**Verification:** `pnpm vitest run functions/services/visual-search/__tests__/visual-search-service.test.js`

---

## Task 4: Sales & Manage Routes, Outbox Consumer, Cron & Backfill CLI

**Files:**
- Modify: `functions/lib/hono/routes/sales/products.js`（在 `GET /:id` 前挂载 `GET /visual-search/status` 与 `POST /visual-search` + 单销售 6/min & 40/h 专用限流）
- Modify: `functions/lib/hono/_shared/audit-route-exclusions.js`（登记非写库查询型 `POST /visual-search` 分类，保障审计覆盖门禁）
- Create: `functions/lib/hono/routes/manage/visual-search.js`（`GET /status` + `POST /sync` + `requirePermission` + `auditRouteDeclarations` + `scheduleAuditEvent`）
- Modify: `functions/lib/hono/app.js`（挂载 `/api/manage/visual-search`）
- Modify: `functions/services/DomainEventCatalog.js` & `functions/services/DomainOutboxConsumers.js`
- Create: `functions/services/consumers/visual-index-consumer.js`（仅标脏 D1，不在写请求路径调 AI）
- Create: `functions/api/cron/visual-index.js`（`CRON_SECRET` 鉴权，消费 `backfill` 池并发布快照）
- Create: `scripts/backfill-visual-embeddings.mjs`（安全分页断点续传刷库脚本）
- Modify: `wrangler.toml`（顶层、`env.preview`、`env.production` 显式声明 `[ai]` 与安全默认变量）
- Test: `functions/lib/hono/routes/sales/__tests__/visual-search-route.test.js`

**Verification:** `pnpm qa:check-audit-route-coverage && node --no-experimental-strip-types --input-type=module -e "import('./functions/lib/hono/app.js')" && pnpm vitest run functions/lib/hono/routes/sales/__tests__/visual-search-route.test.js`

---

## Task 5: Frontend Image Cropper Utility, Icons, Modal & Composable

**Files:**
- Create: `src/utils/visual-search-image.ts`（EXIF-safe 解码、归一化框选几何、Canvas 裁切并压缩 ≤640px WebP/JPEG、客户端格式/体积预检）
- Modify: `src/components/ui/AppIcon.vue`（新增 `camera`、`photo` 图标）
- Create: `src/components/sales/SalesVisualCropModal.vue`（基于 `Modal.vue` 原语、Pointer Events 拖拽/缩放框选、全图识别与确认识款操作）
- Modify: `src/utils/constants.ts` & `src/composables/useSalesProducts.ts`
- Modify: `src/locales/zh-CN/sales.js` & `src/locales/en/sales.js`
- Test: `src/utils/__tests__/visual-search-image.test.ts`

**Verification:** `pnpm qa:check-i18n && pnpm qa:check-design-system && pnpm vitest run src/utils/__tests__/visual-search-image.test.ts`

---

## Task 6: SalesCatalogView & SalesSearchView Integration

**Files:**
- Modify: `src/views/sales/SalesCatalogView.vue`（搜索栏右侧新增相机快捷按钮，仅在启用时显示，一键直达 `/sales/search?visual=1`）
- Modify: `src/views/sales/SalesSearchView.vue`（搜索栏相机入口、发现态拍照识款引导、裁切弹窗联动、图搜结果态顶部缩略图与重框选、商品卡片相似度分档徽标、与 `SalesFilterDrawer` 二次筛选联动复用缓存、429 熔断优雅降级）
- Test: `src/views/sales/__tests__/SalesVisualSearch.test.js`

**Verification:** `pnpm vitest run src/views/sales/__tests__/SalesVisualSearch.test.js src/views/sales/__tests__/SalesSearchAndFilter.test.js src/views/sales/__tests__/SalesCatalogAndDetail.test.js`

---

## Task 7: Local Migration, Full Gate Suite, Build & Headless Chrome Visual Check

**Commands:**
- `yes | pnpm db:migrate:local`
- `pnpm lint && pnpm typecheck:frontend && npx tsc --noEmit -p tsconfig.backend.json`
- `pnpm qa:check-design-system && pnpm qa:check-direct-protected-fetch && pnpm qa:check-i18n && pnpm qa:check-audit-route-coverage && pnpm db:migrations:check-prefix && pnpm audit --prod`
- `node --no-experimental-strip-types --input-type=module -e "import('./functions/lib/hono/app.js')"`
- `pnpm test:unit:run && pnpm build`
- 单实例无头 Chrome 390×844 实机抽检相机入口、裁切弹窗、图搜结果与 429 熔断降级提示（遵循 macOS Rule #5 优雅清理）。
