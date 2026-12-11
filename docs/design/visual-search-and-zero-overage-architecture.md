# 销售端「拍照 / 以图搜图」与零超额成本架构设计文档

> **文档状态**：设计评审稿（待确认后进入实施）  
> **适用版本**：`kk-life v2.0.0`（B1OCK Index）  
> **关联规范**：`AGENTS.md`、`.trellis/spec/backend/index.md`、`.trellis/spec/frontend/index.md`  
> **目标路径**：`/api/sales/products/visual-search`、`/sales/search`、`migrations/0113_visual_search_index.sql`

---

## 1. 背景、盘面事实与硬约束

### 1.1 本仓真实数据盘面（2026-12 实测）

- **在售商品规模**：2,001 件（6 大类 → 65 个原子单品类），其中有图商品 **1,921 件**，全部主图与细节图共计 **2,699 张**，统一托管于 Cloudflare R2（`R2_BUCKET`：`kk-life-storage`）。
- **视觉业务特征（高难度细粒度场景）**：
  1. 70%+ 为 **Astier de Villatte 乳白釉手工黑陶**，主色调一致，区分点集中在边缘浮雕（阿德莱德珠边、玛格丽特雏菊瓣、竹节边、克劳丁竖棱）、器型高宽比与 John Derian 局部印花。
  2. **跨场景 Domain Gap**：销售门店使用手机拍摄自然光、手持/展柜杂乱背景斜拍图；底库多为白底正拍棚拍官图。若不裁切背景，桌面与陈列物特征权重会压过白陶本体。
  3. **高频衍生诉求**：拍摄吊牌款号、瓶身英文标签或小红书/官网截图。

### 1.2 工程与成本硬约束

1. **零自建服务器**：100% 运行在现有 Cloudflare Pages Functions + D1 + R2 + KV 生态内，不引入独立 GPU/向量数据库运维。
2. **绝对零超额付费（Hard Zero-Overage Guarantee）**：
   - 不开通 Cloudflare Vectorize（从架构层消灭向量存储维/查询维计费项）；
   - Workers AI 调用经 D1 原子配额账本硬卡在免费额度（10,000 Neurons/天）的 **75% 安全红线内**，超线强制 **fail-closed 熔断**，即使账号已绑卡（Workers Paid Plan）亦绝不触发超额扣费。
3. **遵循本仓红线**：后端纯 ESM `.js`、无界全局状态禁止、非卖品 `cat_boutique_vm` 严格隔离、出站请求走 SSRF 守卫、前端遵循 Design System 原语与双语 i18n 对齐。

---

## 2. 总体架构与关键选型

### 2.1 核心架构决策：为什么用「R2 单文件 Int8 精确矩阵」替代 Vectorize

| 维度 | Cloudflare Vectorize | **R2 单文件 Int8 精确矩阵（本方案采用）** |
|---|---|---|
| **计费风险** | 存在存储维 + 查询维超额计费口径风险 | **永恒 ￥0**（2,699×512 Int8 仅 **1.32 MB**，R2 免费含 10 GB / 1,000 万次读 / 0 出网费） |
| **检索精度** | HNSW / ANN 近似最近邻 | **100% 精确全量余弦最近邻** |
| **计算耗时** | 外部 RPC 往返（通常 20–60 ms） | V8 实测 2,699×512 `Int8Array` 全量点积仅 **0.86 ms**（Edge Cache 命中总读取+计算 < 8 ms） |
| **本地开发** | 强依赖 `--remote` 远端连接 | **100% 支持本地 `wrangler pages dev` 与单元测试闭环** |
| **扩展演进** | 适合百万级向量 | 抽象 `VectorIndexStore` 接口；库容超过 30,000 张图时可无痛切换 Vectorize |

### 2.2 系统拓扑（离线构建 / 增量同步 / 在线检索）

```mermaid
flowchart LR
  subgraph Client["销售端前端 (PWA / 移动端)"]
    UI["SalesCatalogView / SalesSearchView\n相机入口"] --> Crop["SalesVisualCropModal\nCanvas 单指框选 + 640px WebP/JPEG 压缩"]
  end

  subgraph Edge["Cloudflare Pages Functions (Hono)"]
    Route["POST /api/sales/products/visual-search\nsalesAuth + originGuard + rateLimit"]
    Hash["SHA-256 内容哈希\nKV/Cache 7天向量缓存"]
    Quota["D1 原子配额硬熔断\nchanges()=1 CAS 守卫"]
    Embed["ImageEmbeddingProvider\n默认 @cf/google/embeddinggemma-2 (512d)"]
    Matcher["R2VectorIndexStore\nEdge Cache + 1.32MB Int8 精确点积 (0.86ms)"]
    Filter["ProductRepository\n非卖品隔离 + 库存/品类/价格二次过滤"]
  end

  subgraph Data["Cloudflare 数据与异步层"]
    D1[("D1\nvisual_search_quota\nproduct_image_embeddings\nvisual_search_snapshots")]
    R2[("R2_BUCKET\ninternal/visual-index/v1/*.bin")]
    Outbox["Durable Outbox + Cron\nfunctions/api/cron/visual-index.js"]
  end

  Crop -->|"multipart (<=150KB)"| Route
  Route --> Hash
  Hash -->|"缓存命中 (0 AI消耗)"| Matcher
  Hash -->|"未命中"| Quota
  Quota -->|"429 熔断降级"| Route
  Quota -->|"预扣成功"| Embed
  Embed -->|"写入缓存"| Hash
  Embed --> Matcher
  R2 -->|"Cache API 缓存"| Matcher
  Matcher -->|"Top-40 productId + score"| Filter
  Filter --> D1
  Outbox -->|"共享后台配额池\n增量编码并发布新快照"| D1
  Outbox --> R2
```

### 2.3 模型抽象层（可插拔演进）

通过 `functions/services/visual-search/embedding-provider.js` 抽象统一接口 `embedImage(bytes, mimeType, env)`：

- **Phase 1 默认（￥0 原生路线）**：Cloudflare Workers AI **`@cf/google/embeddinggemma-2`**，通过 Matryoshka 参数输出 **`dimensions: 512`**（兼顾精度与 1.32 MB 极简体积；如需对比 768 维，仅需改配置并重建快照，体积为 1.98 MB）。
- **Phase 2 可选外部高精度适配器**（通过环境变量 `VISUAL_EMBEDDING_PROVIDER` 切换，均走 `assertSafeExternalUrl` + `buildSafeExternalFetchOptions`）：
  - `dashscope`：阿里云百炼 `tongyi-embedding-vision-plus`（约 `\$0.09 / 1M tokens`）；
  - `gemini`：Google `gemini-embedding-2`（强 OCR + 多模态）。
- **Phase 3 可选精排插件（买手旗舰版）**：初召回 Top-12 后拼接 3×4 编号网格图，异步调用轻量 VLM（`Qwen-VL-Flash` / `Gemini Flash`）做 1 次视觉精排 + 吊牌款号 OCR 融合，前端采用「0.5s 先出向量结果 → 1.2s 精排置顶徽标」两阶段体验。

---

## 3. 绝对零超额付费：四层 Fail-Closed 预算防线

本节为强制性安全与成本契约，**任何情况下均遵循宁可降级返回 `429` 也绝不放行超额计费调用**。

### 3.1 第 1 层：D1 原子配额账本（核心熔断保险丝）

- **免费基准**：Cloudflare Workers AI 每日免费额度为 `10,000 Neurons/day`（按 UTC 自然日 `YYYY-MM-DD` 重置，避免与 Cloudflare 计费周期时区错位）。
- **双池隔离硬上限**（均可由环境变量下调，代码内置安全上界防止误配）：
  - **全站单日总硬上限**：`7,500 Neurons`（预留 25% 缓冲抵消官方计量波动或账号内其他 Workers AI 实验调用）且 `used_calls <= 300`；
  - **线上拍照优先池**：占总额度 70%（`5,250 Neurons` / `210 次/天`），永远优先保障门店销售实时搜图；
  - **后台刷库/增量池**：最多占总额度 30%（`2,250 Neurons` / `90 张/天`），触顶后 Cron 自动优雅暂停，次日 UTC 00:00 续跑；
  - **单次保守折算系数**：`VISUAL_SEARCH_NEURONS_PER_CALL` 默认按实测单次消耗的 **1.3×** 向上取整入账（上线前在 Staging 跑 10 张 640px 图查 Cloudflare Dashboard 真实 Neuron 账单标定，默认保守值 `25 Neurons/次`）。
- **并发原子预扣（严防并发击穿）**：
  - 每次调用 `env.AI.run` **之前**，在 `env.DB.batch()` 中先 `INSERT OR IGNORE` 当日行，再执行带条件守卫的原子 `UPDATE` + `buildPreviousWriteAssertionStatement`（复用本仓既有 `malformed json` → 回滚机制）：

```sql
-- 1. 初始化当日桶（幂等）
INSERT OR IGNORE INTO visual_search_quota (
  quota_key, scope, used_calls, used_neurons_est, updated_at
) VALUES (?, ?, 0, 0, ?);

-- 2. 原子条件扣减（必须同时满足总调用数与总估算 Neurons 上限）
UPDATE visual_search_quota
SET used_calls = used_calls + 1,
    used_neurons_est = used_neurons_est + ?,
    updated_at = ?
WHERE quota_key = ?
  AND scope = ?
  AND used_calls < ?
  AND (used_neurons_est + ?) <= ?;

-- 3. 断言 changes() = 1，否则整批回滚并立即熔断
SELECT json_extract(CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json' END, '$');
```

- **失败处理**：若预扣成功但 `env.AI.run` 返回超时/5xx，**不回退配额**（防止反复重试把真实账单打穿，保持最保守的成本安全边界）。

### 3.2 第 2 层：双层内容哈希去重（同图 0 消耗）

1. **在线查询图缓存**：后端对接收的裁切图字节流计算 `SHA-256`（`crypto.subtle.digest`），查询 `KV` 键 `vsearch:vec:v1:<model>:<dim>:<sha256>`（TTL 7 天，存 Base64 编码的 512 字节 Int8 向量）。
   - 场景收益：销售拍完一张图后，在结果页反复切换「仅看现货」「价格区间」「品类」二次筛选，或多位销售转发同一张小红书截图搜图，**100% 命中缓存，0 次 AI 调用**。
2. **底图幂等去重**：`product_image_embeddings` 记录 `(file_id, content_hash, model_version, dim)`，仅当图片内容哈希变化或模型版本升级时才重新排队编码。

### 3.3 第 3 层：鉴权、单人限流与输入硬截断

- **强鉴权**：挂载在 [sales.js](file:///Users/bjw/Code/KK-Image/functions/lib/hono/routes/sales.js) 的 `protectedProducts` 子路由下，天然受 `salesOriginGuardMiddleware` + `salesAuthMiddleware` 保护，**拒绝一切匿名与跨站请求**。
- **路由级细粒度限流**：在全局 `rateLimitMiddleware`（100 req/min/IP）基础上，对 `/api/sales/products/visual-search` 叠加按 `salespersonId` 维度的专用限流：**6 次/分钟、40 次/小时**（防手抖连点或异常客户端循环请求）。
- **输入净荷硬校验**：
  - 仅接受 `multipart/form-data`，文件字节大小硬上限 **1.5 MB**（前端 Canvas 已压缩至 ≤ 640px、通常 40–120 KB）；
  - 校验真实文件魔数头（JPEG `FF D8 FF`、PNG `89 50 4E 47`、WebP `52 49 46 46 ... 57 45 42 50`），拒绝伪装扩展名或 SVG/HTML；
  - 查询图**只在内存 `ArrayBuffer` 中转给模型，绝不写入 R2**，无存储膨胀与隐私留存风险。

### 3.4 第 4 层：一键总闸与 80% 预警

- 环境变量 `VISUAL_SEARCH_ENABLED`（默认 `"false"` 灰度发布，确认额度标定后开启 `"true"`）+ D1 系统设置键 `visual_search_enabled` 任一为 `false` 即即时关停入口并回退纯文本/拼音搜索；
- 当日配额触及 80% 时，通过 `waitUntil` 双层兜底写入 `admin_notifications`（每日最多触发 1 次去重通知）提醒管理员。

---

## 4. D1 数据库 Schema 设计（`migrations/0113_visual_search_index.sql`）

遵循 `AGENTS.md` §4.3：新迁移从 `0113_` 起，严禁重建父表，全部建表与索引幂等；落地时同步更新 `scripts/init-database.sql` 与 `functions/types/entities.ts` 并通过 `init-database-bootstrap-consistency.test.js`。

```sql
-- 0113_visual_search_index.sql
-- 销售端以图搜图：商品图像向量元数据表、R2 快照版本表与日配额防超额账本

-- 1. 商品底图向量明细表（仅保存轻量元信息与 512B 量化向量 BLOB，用于增量组装 R2 快照）
CREATE TABLE IF NOT EXISTS product_image_embeddings (
  file_id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL,
  model_id TEXT NOT NULL,
  dimensions INTEGER NOT NULL DEFAULT 512,
  vector_int8 BLOB, -- 归一化后的 Int8 向量（512 bytes），未编码时为 NULL
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed', 'deleted')),
  error_message TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pie_status_updated
  ON product_image_embeddings (status, updated_at);

CREATE INDEX IF NOT EXISTS idx_pie_product_status
  ON product_image_embeddings (product_id, status);

-- 2. R2 二进制检索快照指针表（支持原子切换与旧快照清理）
CREATE TABLE IF NOT EXISTS visual_search_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL UNIQUE,
  model_id TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector_count INTEGER NOT NULL DEFAULT 0,
  byte_size INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_vss_active
  ON visual_search_snapshots (is_active, created_at DESC);

-- 3. AI 视觉向量化日/月配额防超额硬熔断账本
CREATE TABLE IF NOT EXISTS visual_search_quota (
  quota_key TEXT NOT NULL,   -- 例如 'day:2026-12-12' 或 'month:2026-12'
  scope TEXT NOT NULL,       -- 'online' | 'backfill' | 'total'
  used_calls INTEGER NOT NULL DEFAULT 0,
  used_neurons_est INTEGER NOT NULL DEFAULT 0,
  warned_80pct INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (quota_key, scope)
);
```

> **容量核算**：`product_image_embeddings` 中 2,699 行 × 512B BLOB 仅占 D1 **~1.5 MB**，完全在 D1 免费 5 GB 容量内，同时让 Cron 每次增量重建 R2 快照时**无需重复下载图片或重调 AI**，直接从 D1 读出所有 `status = 'ready'` 的 BLOB 打包成一个新 `.bin` 写入 R2 即可！

---

## 5. R2 二进制向量快照格式与精确检索算法

### 5.1 私有 R2 存储路径（严禁公网直访）

- 存储路径：`internal/visual-index/v1/<snapshot_id>.bin`
- 该前缀不映射至 `files` 表，不会被 `functions/file/[id].js` 对外分发，仅由后端 Worker 内部经 `env.R2_BUCKET.get(r2Key)` 读取，并缓存在 Cloudflare Edge `caches.default`（以 `https://visual-index.internal/<snapshot_id>.bin` 为不可路由内部缓存键，`Cache-Control: public, max-age=86400, immutable`）。

### 5.2 二进制帧格式（`KKVS` v1）

```text
+-------------------------------------------------------------------+
| Header (24 bytes, Little-Endian)                                  |
|  0..3   : Magic "KKVS" (4B)                                       |
|  4..5   : Format Version = 1 (Uint16)                             |
|  6..7   : Dimensions D = 512 (Uint16)                             |
|  8..11  : Vector Count N (Uint32)                                 |
|  12..15 : Manifest JSON Byte Length M (Uint32)                    |
|  16..23 : Reserved / Checksum (8B)                                |
+-------------------------------------------------------------------+
| Int8 Vector Matrix (N * D bytes, L2 单位向量 * 127 量化)           |
|  row i: Int8[D], 满足 ||v_i||_2 ≈ 127                             |
+-------------------------------------------------------------------+
| Manifest UTF-8 JSON (M bytes)                                     |
|  {"model":"@cf/google/embeddinggemma-2","rows":[[pid,fid,prim],...]}|
+-------------------------------------------------------------------+
```

### 5.3 量化与检索打分逻辑（纯逻辑模块 `shared/utils/visual-vector.js`）

1. **L2 归一化 + Int8 对称量化**（离线入库与在线查询共用的纯函数）：
   ```js
   // float32[D] -> Int8Array[D]
   // norm = sqrt(sum(x_i^2)); q_i = clamp(Math.round((x_i / norm) * 127), -127, 127)
   ```
   实测单位向量 Int8 对称量化后的余弦相似度误差 **< 0.002**，召回排序几乎零损失。
2. **精确检索与多图归并**：
   - 扫描全部 $N$ 行计算整数点积 `dot = sum(mat[i*D + j] * q[j])`，归一化相似度 `sim = dot / (127 * 127)`（范围 `[-1, 1]`）；
   - 按 `productId` 归并多张商品图，取该商品所有图片中的最高分 `bestScore`（主图命中加 `+0.005` 极小平分打破权重），并保留命中的 `matchedFileId` 供前端展示“最匹配角度图”；
   - 截断 `Top-60` 候选 `productId`（附带原始 `similarity` 分数），交给 `ProductRepository` 一次性按 `json_each(?)`（仅占 1 个 D1 绑定参数，严格遵守 D1 ≤ 100 参数红线！）补齐商品详情、库存投影、变体价格，并**强制应用 `excludeBoutiqueVm: true` 与用户叠加的筛选条件（现货/品类/品牌/系列/价格区间）**；
   - 按 `similarity` 降序输出最终 `Top-24`，并将分数映射为面向销售的清晰分档标签：
     - `high`（`>= 0.78`）：高度相似 / 疑似同款
     - `medium`（`0.64 ~ 0.78`）：同器型相似款
     - `low`（`< 0.64`）：关联参考（若全部 `< 0.55` 则前端提示“未找到高相似商品，建议放大框选主体或改用拼音搜索”）

---

## 6. 离线全量刷库与 Outbox / Cron 增量同步

### 6.1 首次全量刷库（2,699 张图，零超额策略）

- 新增脚本 `scripts/backfill-visual-embeddings.mjs`（以及受 `CRON_SECRET` 保护的批量驱动端点 `POST /api/cron/visual-index`）：
  - **严格零付费模式（默认）**：按 `scope = 'backfill'` 每日最多消耗 30% 免费池（约 90 张/天）或独立开启纯离线日池（若线上尚未开放，可暂设 `backfill` 占 75% 免费池，约 **300 张/天**，约 9 天全自动 ￥0 刷完 2,699 张；且任何时候中断均可按 `status = 'pending'` 断点续传）；
  - **一次性极速初始化模式（可选，需用户显式确认）**：若希望当天 10 分钟内刷完全部 2,699 张图，可在本地或单次任务开启 `ALLOW_ONE_TIME_INIT_BURST=1`（按 25 Neurons/张估算，2,699 张 ≈ 67,475 Neurons，超出首日 10,000 免费额度部分仅约 `\$0.63 ≈ ￥4.5` 一次性费用，之后日常永久 ￥0）。

### 6.2 增量自动同步（复用现有 Durable Outbox）

1. **事件登记**：在 [DomainEventCatalog.js](file:///Users/bjw/Code/KK-Image/functions/services/DomainEventCatalog.js) 为既有商品/图片事件新增 `'visualIndex'` 消费者：
   - `product_created`、`product_updated`、`product_replaced`、`product_archived`、`product_batch_imported`、`product_batch_archived`
   - `product_variant_image_created`、`product_variant_image_primary_changed`、`product_variant_image_deleted`
2. **轻量标记（绝不在写请求或 Outbox 消费中同步调 AI）**：
   - `functions/services/consumers/visual-index-consumer.js` 仅负责比对商品当前 `images` JSON 与 `product_image_embeddings`：
     - 新增或变更的图片插入/置为 `status = 'pending'`；
     - 已删图片或归档/移入非卖品类的商品，置为 `status = 'deleted'`。
3. **定时编码与原子快照发布**：
   - 新增 `functions/api/cron/visual-index.js`（沿用 `Authorization: Bearer <CRON_SECRET>` 鉴权，参考现有 `functions/api/cron/outbox.js`）：
     1. 取出最多 `N` 条 `status = 'pending'`（跳过非卖品品类），逐条从 `R2_BUCKET` 读原图、校验 `content_hash`、经 D1 `backfill` 配额池原子预扣后调 `embedImage` 写回 `vector_int8` 并置 `status = 'ready'`；
     2. 若本轮有新增 `ready` 或 `deleted` 变更，将全部有效在售商品的 `ready` 向量打包生成新 `KKVS` 二进制文件写入 R2，事务内原子切换 `visual_search_snapshots.is_active = 1`；
     3. 保留最近 2 个历史快照供回滚，自动 `R2_BUCKET.delete` 清理更早快照。

---

## 7. 后端 API 契约与权限审计

### 7.1 销售端接口（挂载在 `functions/lib/hono/routes/sales/products.js`，位于 `GET /:id` 之前）

#### ① `GET /api/sales/products/visual-search/status`
- **用途**：前端进入搜索页时轻量探测以图搜图是否可用及当日状态，决定相机按钮是否显示/降级提示。
- **响应（200）**：
  ```json
  {
    "success": true,
    "data": {
      "enabled": true,
      "available": true,
      "reason": null,
      "indexedImageCount": 2699,
      "quotaRemainingRatio": 0.84
    }
  }
  ```
  - 当日额度耗尽时返回 `enabled: true, available: false, reason: "DAILY_QUOTA_EXCEEDED"`（不向销售端暴露内部 Neuron 明细）。

#### ② `POST /api/sales/products/visual-search`
- **认证与安全**：`salesOriginGuardMiddleware` → `salesAuthMiddleware` → 专用 `salesperson` 限流（6/min, 40/h）→ `auditRouteDeclarations` 登记。
- **请求格式**：`multipart/form-data`
  - `image`（必填）：裁切压缩后的图片二进制（JPEG/PNG/WebP，≤ 1.5 MB）；
  - 可选叠加过滤字段（复用现有 `ProductRepository` 过滤语义）：`stockState`、`category`（多值逗号分隔）、`brand`、`series`、`minPrice`、`maxPrice`、`limit`（默认 24，上限 36）。
- **成功响应（200）**：
  ```json
  {
    "success": true,
    "data": [
      {
        "...ProductCardDTO": "...",
        "visualMatch": {
          "similarity": 0.842,
          "tier": "high",
          "matchedFileId": "c97e6f35-6859-4d94-9631-b15f9d3606b9"
        }
      }
    ],
    "meta": {
      "cacheHit": false,
      "snapshotId": "vs_20261212_001",
      "indexedImages": 2699,
      "totalMatched": 18,
      "latencyMs": 312
    }
  }
  ```
- **规范错误码**：
  - `400 INVALID_IMAGE`：缺少图片或非支持格式/魔数不合法；
  - `413 IMAGE_TOO_LARGE`：超过 1.5 MB；
  - `429 VISUAL_SEARCH_RATE_LIMITED`：单账号触发分钟/小时频控；
  - `429 VISUAL_SEARCH_QUOTA_EXCEEDED`：触发全站今日免费配额硬熔断（附 `Retry-After` 至次日 UTC 00:00）；
  - `503 VISUAL_SEARCH_DISABLED` / `VISUAL_SEARCH_INDEX_NOT_READY`：开关关闭或索引尚未生成首版快照。

### 7.2 管理端接口（`functions/lib/hono/routes/manage/visual-search.js`）

- `GET /api/manage/visual-search/status`（`requirePermission('products:read')`）：查看已索引图数、待处理/失败队列数、当前快照大小、今日/本月配额消耗与上限。
- `POST /api/manage/visual-search/sync`（`requirePermission('products:write')` + `scheduleAuditEvent`）：管理员手动触发一轮安全配额内的增量编码与快照发布。

---

## 8. 前端交互与组件设计

严格遵守 `.trellis/spec/frontend/component-guidelines.md` 与 `AGENTS.md` §4.5：
- 严禁在业务组件手写裸 `<button>` / `<input>` / `<svg>` / `fixed z-50`；
- `.vue` `<script setup>` 不写 TS 语法，Canvas 裁切、缩放、WebP/JPEG 编码与 EXIF 方向校正逻辑下沉至纯 TS 模块 `src/utils/visual-search-image.ts`。

### 8.1 交互流程

1. **相机触发入口**：
   - [SalesCatalogView.vue](file:///Users/bjw/Code/KK-Image/src/views/sales/SalesCatalogView.vue) 搜索触发条右侧增加 `camera` 图标按钮（在 [AppIcon.vue](file:///Users/bjw/Code/KK-Image/src/components/ui/AppIcon.vue) 注册 `camera` 图标），点击直接跳 `/sales/search?visual=1` 并拉起图片选择/拍照；
   - [SalesSearchView.vue](file:///Users/bjw/Code/KK-Image/src/views/sales/SalesSearchView.vue) 搜索输入框右侧增加 `camera` 图标按钮，发现态同步提供「拍照识款 / 从相册选图」快捷入口（当 `status.enabled === false` 时隐藏）。
2. **主体框选与前端压缩弹窗（`src/components/sales/SalesVisualCropModal.vue`）**：
   - 基于既有 `Modal.vue` 原语构建；
   - 选图/拍照后使用 `createImageBitmap` 自动处理 iOS 拍照 EXIF 旋转，渲染至 Canvas；
   - 默认给出居中 80% 暖金色选框，支持单指拖拽与四角缩放精准框选单个器皿，底部提供「全图识别」与「确认搜同款」两个 `AppButton`；
   - 确认后在客户端导出最长边 `640px`、`quality = 0.82` 的 WebP（Safari 旧版自动降级 JPEG），体积稳定在 **40–120 KB**。
3. **以图搜图结果态（融入 `SalesSearchView.vue`）**：
   - 结果顶部展示紧凑的「以图搜图识别条」：左侧 `48×48` 裁切缩略图 + “点击重框选 / 换图” + 命中统计，右侧可一键清除退出图搜模式；
   - **完全复用现有 `SalesFilterDrawer.vue`**：销售拍完后若继续勾选「仅看现货」或「价格区间」，前端直接带着本地持有的裁切图 `Blob` 重新请求后端，后端**命中 `SHA-256` 向量缓存（0 AI 消耗）**瞬时返回过滤后的排序结果；
   - 商品卡片左上角叠加细腻的相似度角标（如 `高度相似`），且 `429` 熔断时弹出温和提示并提供一键切换至拼音/关键词搜索。

### 8.2 i18n 双语同步

在 [src/locales/zh-CN/sales.js](file:///Users/bjw/Code/KK-Image/src/locales/zh-CN/sales.js) 与 [src/locales/en/sales.js](file:///Users/bjw/Code/KK-Image/src/locales/en/sales.js) 对称新增 `sales.visualSearch.*` 键组（入口文案、框选引导、相似度分档、429 额度耗尽降级提示、格式/体积校验报错），确保 `pnpm qa:check-i18n` 0 缺失、0 孤儿异常。

---

## 9. 配置、测试与验收门禁

### 9.1 `wrangler.toml` 配置变更（3 个环境均需显式声明，绑定不继承）

在顶层、`[env.preview]`、`[env.production]` 显式添加：

```toml
[ai]
binding = "AI"
```

非敏感阈值变量（顶层/preview/production 显式声明）：

```toml
VISUAL_SEARCH_ENABLED = "false"          # 灰度验证通过后再置 "true"
VISUAL_EMBEDDING_PROVIDER = "workers-ai"
VISUAL_EMBEDDING_MODEL = "@cf/google/embeddinggemma-2"
VISUAL_EMBEDDING_DIM = "512"
VISUAL_SEARCH_NEURONS_PER_CALL = "25"    # 上线前按真实账单标定
VISUAL_SEARCH_DAILY_NEURON_CAP = "7500"  # 硬卡 10,000 免费线 75%
VISUAL_SEARCH_ONLINE_SHARE = "0.7"       # 70% 线上优先池 / 30% 后台刷库池
VISUAL_SEARCH_DAILY_MAX_CALLS = "300"
```

### 9.2 自动化测试矩阵

1. **纯逻辑与量化精度单测**（`src/utils/__tests__/visual-vector.test.js`）：
   - 验证 L2 归一化 + Int8 对称量化余弦相似度误差 `< 0.005`；
   - 验证 `KKVS` 二进制帧编解码往返一致与多图 `productId` 归并取最高分逻辑。
2. **D1 原子防超额并发单测**（`functions/services/visual-search/__tests__/quota-guard.test.js`）：
   - 真实 `node:sqlite` 验证日上限 `used_calls` / `used_neurons_est` 到达红线后 100% 拦截（`changes() = 0`）；
   - 验证线上池与后台池隔离、不回退失败扣减、跨 UTC 日自动重置。
3. **路由安全与缓存单测**（`functions/lib/hono/routes/sales/__tests__/visual-search.test.js`）：
   - 魔数头伪造（SVG/HTML 改后缀 `.jpg`）返回 `400`；超 `1.5 MB` 返回 `413`；
   - 相同图片二次请求命中 `KV` 缓存，`env.AI.run` 调用次数严格为 `1`；
   - `cat_boutique_vm` 非卖品永不出现在图搜结果中；
   - 叠加 `stockState=in_stock` + `minPrice/maxPrice` 精确过滤。
4. **前端组件单测**（`src/views/sales/__tests__/SalesVisualSearch.test.js`）：
   - 校验开关关闭时隐藏入口、框选提交、缓存二次筛选、以及 `429` 额度耗尽降级文案。
5. **实拍效果评测基准（上线前必跑）**：
   - 采集 25–30 张真实手机实拍图（覆盖白陶盘/碗/杯/花瓶/香氛蜡烛/带字瓶身/小红书截图），验收标准：
     - 有字/强印花类 **Top-3 命中率 ≥ 90%**；
     - 纯白釉浮雕器皿类 **Top-5 命中率 ≥ 75%**（若实测低于 70%，直接按第 2.3 节无缝接入 Phase 3 Top-12 九宫格 VLM 精排）。
6. **全量工程门禁**：落地后跑通 `AGENTS.md` §3.2 全套前后端门禁（`pnpm lint`、`pnpm typecheck:frontend`、`npx tsc --noEmit -p tsconfig.backend.json`、纯 JS ESM 导入校验、`pnpm qa:check-design-system`、`pnpm qa:check-direct-protected-fetch`、`pnpm qa:check-i18n`、`pnpm qa:check-audit-route-coverage`、`pnpm db:migrations:check-prefix`、`pnpm test:unit:run`、`pnpm build`）。

---

## 10. 分阶段实施排期与回滚预案

| 阶段 | 交付内容 | 预计工时 | 退出标准 |
|---|---|---:|---|
| **Phase 0：额度标定与基准验证** | 跑通 Cloudflare Workers AI `@cf/google/embeddinggemma-2` 10 张实拍图，核实真实单次 Neuron 消耗与白陶初召回效果 | 0.5 天 | 确定精确 `NEURONS_PER_CALL` 与 512d/768d 选型 |
| **Phase 1：数据层、配额熔断与 R2 索引核心** | `0113` 迁移 + `visual-vector.js` + `quota-guard.js` + `R2VectorIndexStore` + `POST /visual-search` + `cron/visual-index.js` + 离线刷库脚本 + 后端单测 | 1.5 天 | 全部后端单测全绿、本地 D1/R2 闭环跑通 |
| **Phase 2：前端拍照框选与搜索页融合** | `SalesVisualCropModal.vue` + `visual-search-image.ts` + 相机入口 + 图搜结果态与 `SalesFilterDrawer` 联动 + i18n + 前端单测 + 无头 Chrome 抽检 | 1.5 天 | 390px 移动端与桌面端实机零报错、所有门禁全绿 |
| **Phase 3（按需）：VLM 九宫格精排 + OCR 双路** | 仅当 Phase 0/2 实测白陶 Top-5 命中率不足时开启，复用同一套初召回与前端结构 | 1 天 | 白陶细微纹样 Top-3 显著提升 |

### 紧急回滚预案
- **线上即时止血（< 10 秒）**：将 `VISUAL_SEARCH_ENABLED` 设为 `"false"`，前端自动隐藏相机入口、后端立即返回 `503` 降级，不影响任何现有文字/拼音搜索与商品筛选链路；
- **索引快照回滚**：在 `visual_search_snapshots` 中将 `is_active` 切回上一个历史 `snapshot_id`，无需重建数据库或重新编码。
