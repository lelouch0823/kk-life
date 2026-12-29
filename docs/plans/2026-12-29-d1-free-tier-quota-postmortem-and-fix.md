# 2026-12-29 线上 D1 免费额度再次超额复盘与根治设计

## 1. 事故现场数据（2026-12-29 20:05 CST 实测）

- 账号下全部 8 个 D1 库 24h 读取汇总：`kk-life-db` 读取 **8,834,117 行**（`read_queries_24h = 10,468`，已触发 `code: 7500` 超额），其余 7 库合计仅 `155,692` 行。
- `wrangler d1 insights kk-life-db --time-period 1d --sort-by reads --sort-type sum` Top 5 SQL：

| 排名 | 24h 总读取行 | 次数 | 单次平均 | 效率 | 代码位置 |
|---|---:|---:|---:|---:|---|
| #1 | **5,080,832** | 223 | 22,784 | 0.1216 | `SalesCatalogSnapshotService._buildSnapshotFromDb`（`SELECT DISTINCT image_ref`） |
| #2 | **1,512,720** | 180 | 8,404 | 0.2543 | `SalesCatalogSnapshotService._buildSnapshotFromDb`（`product_categories` 三表 JOIN） |
| #3 | **1,404,032** | 224 | 6,268 | 0.3333 | `SalesCatalogSnapshotService._buildSnapshotFromDb`（`products` 主查询） |
| #4 | **621,376** | 73 | 8,512 | 0.0000 | `SalesCatalogSnapshotService.loadSearchExtraProductIds`（`variant_upstream_codes`） |
| #5 | **384,684** | 92 | 4,181 | 0.0005 | `SalesCatalogSnapshotService.loadSearchExtraProductIds`（`products_fts`） |

- 近 6h 窗口（14:04–20:04 CST）：即使 KV TTL=600s 满打满算最多 36 个过期窗口，`products` 仍被执行 **177 次**、`image_ref` **133 次**；KV 中 11 个作用域代际号停在 `1798526507860-bfdd35fb`（14:41:47 CST 一次订单/库存变更批量失效）。

---

## 2. 根因拆解（为什么“免费模式下绝不能写这种代码”）

1. **为了省 3 行点查，在快照里硬塞了 22,784 行/次的 `UNION` 全扫**
   - `8bc9bfab` 为给 `FileDeliveryService` Tier 1 扩面，在销售目录快照里新增了 `SELECT DISTINCT image_ref`（全量 `product_variants` + `variant_images` `UNION`），把单次快照冷建从 `14,834` 行拉升到 `37,618` 行（+154%），单这一条 SQL 24h 就烧掉 508 万行，独自击穿 5M 免费日额度。
2. **高频并发子资源 `/file/:id` 触发无 singleflight 的并发冷建雪崩**
   - Cloudflare Workers (`compatibility_date >= 2024-10-14`) 禁止跨请求共享 Promise，`createVersionedKvCache` 冷未命中时各请求独立重建并经 `safeWaitUntil` 异步写 KV。
   - `FileDeliveryService` Tier 1 为每张图片调用 `getSnapshot()`，一旦 10 分钟 TTL 过期或下单 bump `SALES_PRODUCTS` 代际号，单页并发 20~40 张图片同时打穿 memory + KV，齐刷刷执行 20~40 次 3.7 万行冷建（一次刷新烧掉上百万行）。
3. **SQLite 驱动表反转 + 默认大小写不敏感 `LIKE` 导致索引失效 + 拼音误扫**
   - `loadSearchExtraProductIds` 中 `products_fts` 与 `variant_upstream_codes` 使用普通 `JOIN` / `IN (SELECT ...)`，SQLite 均重排为先扫 2,089 行 `product_projection` + 2,089 行 `products`；同时 `hasAlphaNum` 把纯拼音词（如 `baici`/`tp`）当成款号去扫 `%LIKE%`，导致 `efficiency = 0.0000`。
4. **快照构建静默 `.catch(() => ({ results: [] }))` 存在残缺毒化风险**
   - 当 D1 超额或瞬态失败时，空分类/空关联可能被写入 KV 缓存整个 TTL。

---

## 3. 根治方案与设计变更

| 模块 | 改造内容 | 预期读取降幅 |
|---|---|---|
| `functions/lib/cache/kv-cache.js` | `createVersionedKvCache().get()` 新增 `allowBuild`（默认 `true`），`false` 时严格只读内存/KV 绝不触发冷建 | 阻断高并发子资源雪崩 |
| `functions/services/FileDeliveryService.js` | Tier 1 传 `{ allowBuild: false }`：热命中 0 D1 读，冷未命中直接走 Tier 2 单点索引查（2~10 行） | 并发冷建次数直降 ~95% |
| `functions/services/SalesCatalogSnapshotService.js` | 1. 彻底移除 `SELECT DISTINCT image_ref`（`imageRefs` 零额外读取复用 `products.images`）；<br>2. `product_categories` 改为单表主键覆盖扫描 + 内存过滤；<br>3. `SNAPSHOT_KV_TTL_SECONDS` 600s → 3600s，`MEMORY_TTL` 15s → 30s；<br>4. 仅 `no such table` 回退 `[]`，其他 D1 异常抛错禁毒化 KV；<br>5. `loadSearchExtraProductIds` 全面改用 `CROSS JOIN` 锁定 FTS5 驱动 + `buildAsciiPrefixUpperBound` B-Tree 范围前缀索引 + `+status = 'active'`，纯拼音禁止 `%LIKE%` 全扫 | 单次冷建 `37,618` → ~`8,500` 行（-77%）；自然过期次数 -83%；#4/#5 单次 `8,512`/`4,181` → 个位数行（-99%） |
| `functions/lib/hono/routes/sales/products.js` | `/suggest` 查 `variant_upstream_codes` 先走 B-Tree 范围前缀 `UNION`，仅含数字且前缀不足 30 条时回退 `%LIKE%` | 拼音击键扫表 `4,300+` → ~2 行 |
| `functions/services/ManageProductSuggestSnapshotService.js` | KV TTL 600s → 3600s，内存 TTL 15s → 30s；`upstreamRes` 仅 `no such table` 回退空数组防毒化 | 降低管理端快照自然过期与毒化风险 |
| `AGENTS.md` + `.trellis/spec/backend/database-guidelines.md` | 正式写入「D1 免费额度（5M 行/天）性能红线」与 5 条 Good/Bad 反模式对照，纳入长期工程规范 | 防止后续迭代再次引入同类代码 |

---

## 4. `EXPLAIN QUERY PLAN` 实测前后对比

- **`products_fts` 增量召回**：
  - 改前：`SEARCH pp (is_boutique_vm=? AND active_variant_count>?)` → `SEARCH p` → `LIST SUBQUERY products_fts`（4,181 行/次）
  - 改后：`SCAN products_fts VIRTUAL TABLE INDEX 0:M4` → `SEARCH p USING INTEGER PRIMARY KEY (rowid=?)` → `SEARCH pp USING INDEX sqlite_autoindex_product_projection_1 (product_id=?)`
- **`variant_upstream_codes` 前缀召回**：
  - 改前：`SEARCH pp` → `SEARCH p` → `SEARCH vuc (product_id=? AND status=?)`（8,512 行/次）
  - 改后：`SEARCH variant_upstream_codes USING INDEX idx_vuc_system_code_norm_active (system_code_norm>? AND system_code_norm<?)` + `idx_vuc_supplier_code_norm` → `CROSS JOIN pp` 主键点查
- **`product_variants` 前缀召回**：
  - 改后：`+status = 'active'` 强制命中 `sqlite_autoindex_product_variants_2 (sku)` / `idx_variants_variant_code` / `idx_product_variants_supplier_sku` → `CROSS JOIN pp` 主键点查
- **`product_categories` 快照读取**：
  - 改前：3 表 JOIN 8,404 行/次 → 改后：`SCAN product_categories` 覆盖扫描 + 内存过滤（~2,200 行/次）

---

## 5. 上线与验证提醒

- 本轮修改**无新数据库迁移**（无需执行 `db:migrate:prod`）。
- 需等待 UTC 00:00（北京时间次日 08:00）D1 免费额度重置后，再由用户确认推送并部署生产版本；上线后用 `wrangler d1 insights kk-life-db --time-period 6h --sort-by reads --sort-type sum` 复核 `#1 image_ref` 彻底消失、快照冷建次数骤降且 `#4/#5` 单次扫描降至个位数~数十行。
