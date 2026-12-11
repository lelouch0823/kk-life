# 商品款号清洗、多码归一化与上游查货设计文档

- **状态**：Implemented（已落地并通过全量门禁）
- **日期**：2026-12-10
- **适用范围**：数据库迁移（`migrations/0109_*`）、后端商品与销售端检索接口（`functions/`）、共享归一化工具（`shared/utils/`）、销售端与管理端商品 UI（`src/`）、本地数据清洗与图片批处理脚本（`scripts/`）
- **交互原型参考**：销售端多款号折叠与复制交互模型（默认 1 组 + 展开更多 + 逐个独立复制 + 搜索任意款号命中并自动展开）

---

## 1. 背景与真实数据诊断

### 1.1 业务痛点与核心诉求

上游库存系统（伯俊 ERP 导出的商品表）将 `供应商款号` 强制设为全局唯一，且未分离“商品主档”与“供应商/批次关系”。当同一件真实商品更换供应商或跨年份重新建档时，上游录单员被迫在原厂款号后人工拼接各种后缀（如 `-DL`、`-25`、`！22` 等），同时在上游系统生成全新的 `款号`（系统款号）。

这直接导致两个核心问题：
1. **商品裂变与浏览混乱**：同一件真实商品被拆成 2~3 条甚至更多记录，品名、年份、价格各自漂移。
2. **查货漏查与反向检索困难**：
   - 销售在浏览商品时，需要拿到该商品对应的**所有系统款号与供应商款号**，逐个复制到上游库存系统查库存，否则极易漏掉老批次或其他货源的库存；
   - 销售拿到实物吊牌或外部发来的某一个 `供应商款号` / `系统款号` 时，需要能在本系统一键搜出这件商品，并立刻看到**它还拥有哪些其他关联款号**，再拿这些款号去上游系统查货。

### 1.2 上游表格与图片包实测基线

基于真实样本文件与官方图片包的全量扫描结果：

| 数据源 | 实测规模与结构特征 | 对设计的直接约束 |
|---|---|---|
| **上游导出表**<br>（伯俊 `.xls`，BIFF8 格式） | 共 **2,747 行 × 59 列**（品牌：`ASTIER DE VILLATTE`）：<br>· `款号`（2,747/2,747 唯一）、`供应商款号`（2,747/2,747 唯一）<br>· 涉及 4 个供应商主体，其中 `杭州半未文化创意有限公司` **46 行**全部为 `-JS` / `-JS1` / `-JS2` / `-JS-1` **金缮修复孤品**（一物一价）<br>· 其余 **2,701 行**普通商品含大量人工后缀：`-DL`(531)、`-25`(408)、`！22`(全角感叹号, 100)、`-22`(85)、`！25`(34)、`！23`(30)、`-1`(32)、`-2`(32)、`-S`(14)、`!22`(9)、`-23`(7)、`-OLD`(3)、`-D`(3)，另有 **31 行** `P210914...` 早期临时号将原厂款号拼在 `品名` 中（如 `碗碟ASPCHO5-AST20000065`） | 1. **金缮作品（46 行）必须保持独立商品**，绝不与普通新品合并；<br>2. **不能对 `(商品, 供应商)` 设唯一约束**——实测同一供应商（`ASTIER DE VILLATTE`）跨年份也会对同一商品产生多条不同 `款号`；唯一键应落在上游 `system_code`（`款号`）；<br>3. 2,701 行普通商品清洗后缀后可归一为约 **1,850 件唯一商品**（其中 **684 件**拥有 2~3 组款号）；<br>4. `.xls` 为二进制 BIFF8，严禁在生产运行时引入高危 `xlsx` 依赖，须由本地预处理工具解析转换。 |
| **官方图片包（双源互补）**<br>1. 法国原厂高清包 `/Volumes/新加卷/B1OCK/ADV/图片包`（8 个法语目录）<br>2. 日本官网图包 `/Volumes/Ventoy/adv-j_images`（更新至 2026-05） | · **源 1（法国高清包）**：原始 **5,231 张 / 10.56 GB**，剔除 `Tout` / `Collections` / `Types` 3 倍镜像副本后净余 **2,446 张唯一图 / 5.37 GB**，单源命中 **1,023 / 1,848 款（55.3%）**<br>· **源 2（日本官网 `adv-j_images`）**：共 **2,355 张 / 155.8 MB**（均张 **67.7 KB**，命名格式 `<系列与品名>_<原厂真实款号>_<序号>.jpg`，100% 可解析原厂款号）<br>· **双源分级互补结果**：在源 1 基础上**新增补齐 +592 款 2024–2026 商品配图**，普通商品自动配图总覆盖率直接提升至 **1,615 / 1,848 款（87.4%）**，仅余 233 款待补图 | 1. 两个图包均严格按**原厂真实款号**组织，进一步印证主档以清洗后原厂真实款号（`products.spu`）归并的正确性；<br>2. 采用**主副源分级补位策略**：源 1（高清原图）命中时优先用源 1（压缩转 1600px WebP），避免 962 款重叠商品重复挂载两套白底图；源 1 未命中时自动由源 2（`adv-j_images`）无缝补位；<br>3. 目录名自带官方系列字典（如 `ADL → Adélaïde`、`CLB → Colbert`、`ALX → Alexandre`），自动补全商品 `series` 字段。 |

---

## 2. 设计目标与非目标

### 2.1 目标（Goals）

1. **商品归一化展示**：将因换供应商、换年份裂变的多行记录归一为**唯一 1 件图文完整的商品**；金缮作品（`-JS*`）保持独立商品不合并。
2. **销售端默认克制折叠 + 全量独立可复制**：
   - 默认仅展示最新的 **1 个系统款号 + 1 个供应商款号**；
   - 若存在更多组款号，默认折叠在 **`查看更多款号（还有 N 组）▾`** 中，点击展开后查看全部；
   - **每一个系统款号、每一个供应商款号均支持单独一键复制**，复制后可直接粘贴到上游系统搜索库存。
3. **任意款号双向检索闭环**：
   - 用品名、原厂款号、或该商品名下**任意一个**系统款号 / 供应商款号（容错大小写、空格、全角/半角标点）搜索，均精准命中这唯一 1 件商品；
   - 若搜索命中的是折叠区内的某个款号，进入详情页时**自动展开折叠区并高亮命中的款号**，让销售一眼看清该商品拥有的其余全部款号。
4. **销售端零供应链隐私泄露**：销售端接口（DTO）在服务端硬脱敏，**绝不返回供应商名称、供应商 ID、采购价、采购币种与内部采购备注**。
5. **可复用的数据清洗与配图导入流水线**：提供幂等、支持 `--dry-run` 核对报告的本地清洗归并与图片去重压图配对工具。

### 2.2 非目标（Non-Goals）

- 不实时对接伯俊 ERP 库存接口（销售通过复制款号到上游系统查实时库存）。
- 不在仓库 `package.json` 引入存在安全隐患的 `xlsx` / `xlsx-js-style` 依赖（严守 `AGENTS.md` §4.5 红线）。
- 不改动现有订单履约、`DemandService` 库存预留状态机及已有变体的 `on_hand` 实盘库存值。

---

## 3. 领域模型与数据库 Schema 设计

### 3.1 实体关系与三层编码职责

```mermaid
erDiagram
    products ||--|{ product_variants : "1:N (生活方式商品默认 1:1 单规格)"
    product_variants ||--o{ variant_upstream_codes : "1:N 归并挂载全部上游款号组"

    products {
        TEXT id PK
        TEXT spu UK "清洗后的原厂真实款号 (如 TSCALX2；金缮独立保留 CVRSNPY2-JS1)"
        TEXT product_code UK "内部不可变档案编码 (P...)"
        TEXT name "清洗优选后的干净中文品名"
        TEXT brand
        TEXT category
        TEXT series
        TEXT images "主副图 JSON"
    }

    product_variants {
        TEXT id PK
        TEXT product_id FK
        TEXT sku UK "内部唯一变体编码"
        TEXT variant_code UK "内部不可变变体编码 (V...)"
        REAL price "最新在用批次标准售价"
        REAL cost_price "内部参考成本 (销售端不可见)"
        TEXT supplier_sku "兼容冗余：同步主记录的 supplier_code"
    }

    variant_upstream_codes {
        TEXT id PK
        TEXT product_id FK "冗余 product_id 加速商品级检索与聚合"
        TEXT variant_id FK
        TEXT system_code "上游系统款号 (如 OQ6NU2620 / AST20000031)"
        TEXT supplier_code "上游供应商款号 (如 TSCALX2-DL / TSCALX2！22)"
        TEXT system_code_norm "检索归一列 (去符号大写)"
        TEXT supplier_code_norm "检索归一列 (去符号大写)"
        TEXT supplier_name "内部供应商名 (严禁下发销售端)"
        TEXT year "批次年份 (如 2026)"
        TEXT currency "内部采购币种 (严禁下发销售端)"
        REAL purchase_price "内部采购价 (严禁下发销售端)"
        REAL standard_price "该批次标准标价"
        INTEGER is_primary "1=默认首屏展示组"
        INTEGER sort_order "组内排序"
        TEXT status "active | archived"
        TEXT remark "内部备注 (严禁下发销售端)"
        INTEGER created_at
        INTEGER updated_at
    }
```

### 3.2 新增迁移：`migrations/0109_variant_upstream_codes.sql`

> 当前 `migrations/` 最新编号为 `0108_sales_sessions.sql`，新迁移严格使用 `0109_variant_upstream_codes.sql`（不含非幂等父表重建，纯增量建表与索引）。

```sql
-- 0109_variant_upstream_codes.sql
-- 商品变体多上游款号（系统款号 × 供应商款号）归一化映射表

CREATE TABLE IF NOT EXISTS variant_upstream_codes (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    variant_id TEXT NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
    system_code TEXT NOT NULL,
    supplier_code TEXT,
    system_code_norm TEXT NOT NULL,
    supplier_code_norm TEXT,
    supplier_name TEXT,
    year TEXT,
    currency TEXT DEFAULT 'CNY',
    purchase_price REAL,
    standard_price REAL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
    remark TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

-- 同一条活跃的上游系统款号全局只允许归属一个变体，防止跨商品错绑
CREATE UNIQUE INDEX IF NOT EXISTS idx_vuc_active_system_code_unique
    ON variant_upstream_codes(system_code)
    WHERE status = 'active' AND TRIM(system_code) <> '';

-- 商品详情与列表批量拉取排序索引（主推置顶 -> 最新年份优先 -> sort_order）
CREATE INDEX IF NOT EXISTS idx_vuc_product_active_order
    ON variant_upstream_codes(product_id, status, is_primary DESC, year DESC, sort_order ASC);

CREATE INDEX IF NOT EXISTS idx_vuc_variant_active_order
    ON variant_upstream_codes(variant_id, status, is_primary DESC, year DESC, sort_order ASC);

-- 容错双向检索索引（忽略横杠、空格、全角感叹号及大小写）
CREATE INDEX IF NOT EXISTS idx_vuc_system_code_norm
    ON variant_upstream_codes(system_code_norm);

CREATE INDEX IF NOT EXISTS idx_vuc_supplier_code_norm
    ON variant_upstream_codes(supplier_code_norm)
    WHERE supplier_code_norm IS NOT NULL AND supplier_code_norm <> '';
```

### 3.3 Schema 一致性与向后兼容规则

1. **三处真源同步**：新增 `0109` 迁移时，必须同步更新 `scripts/init-database.sql` 与 `functions/types/entities.ts`（新增 `VariantUpstreamCodeEntity` 类型），确保 `scripts/__tests__/init-database-bootstrap-consistency.test.js` 全表一致性校验 100% 通过。
2. **旧字段平滑兼容**：每次更新变体的 `variant_upstream_codes` 时，将排序第 1 条（`is_primary = 1` 或最新年份首条）的 `supplier_code` 自动同步回填至 `product_variants.supplier_sku`，保证既有导出与旧查询零回归。
3. **D1 批处理红线**：批量按 `product_id` 或 `variant_id` 查询 `variant_upstream_codes` 时，统一使用 `chunkArray(ids, 80)` 分块查询（严守单条 SQL 绑定参数 `<= 100`）；单次 `env.DB.batch()` 严格控制在 `<= 100` 语句内。

---

## 4. 款号清洗与商品归一化规则

纯逻辑规则沉淀在 `shared/utils/upstream-code-normalizer.js`（零框架与运行时耦合，前后端及导入脚本共用）：

### 4.1 检索词与索引归一化 `normalizeLookupToken(raw)`

1. `String(raw ?? '').normalize('NFKC').trim().toUpperCase()`（自动将全角字母数字与全角 `!` 等归一）；
2. 移除所有空白字符及常见连接/脏分隔符：`[\s\-_!！/\\·.,;:|]+`；
3. 示例：
   - `'TSCALX2！22'` → `'TSCALX222'`
   - `'tscalx2!22'` → `'TSCALX222'`
   - `'TSCALX2-DL'` → `'TSCALX2DL'`
   - `'OQ6NU2620'` → `'OQ6NU2620'`

### 4.2 原厂真实款号提取与归并分组 `extractCanonicalProductKey(row)`

按以下固定优先级执行，输出 `{ canonicalSpu, isStandaloneKintsugi, needsManualReview, reviewReason }`：

1. **规则 1：金缮作品硬隔离（绝不合并）**
   - 判定条件（任一满足）：
     - `供应商 === '杭州半未文化创意有限公司'`
     - `供应商款号` 匹配 `/(?:^|[-_!！])JS(?:\d+|-\d+)?$/i`
     - `品名` 包含 `'金缮'`
   - 处理：设 `isStandaloneKintsugi = true`，保留原始 `供应商款号`（大写去首尾空格，如 `CVRSNPY2-JS1`；若同后缀偶发撞号则拼上游 `款号` 兜底）作为独立商品的 `canonicalSpu`，**绝不并入原款新品**。

2. **规则 2：早期 `P21...` 临时号从品名反提原厂款号（无法反提则永久剔除）**
   - 判定条件：`供应商款号` 匹配 `/^P21\d{8,}/i`（实测 31 行）。
   - 处理：尝试从 `品名` 匹配 `/([A-Z]{3,}[A-Z0-9]{2,})\s*[-－]\s*AST\d+/i`（例如从 `碗碟ASPCHO5-AST20000065` 提取出 `ASPCHO5`，实测可自动救回 29/31 行）；
   - **永久剔除红线**：若 `品名` 为纯中文（如 `鸭子烛台` / `小号雏菊盘`，对应 `AST20000188` / `AST20000199`）无法提取原厂编码，则标记 `missingFactoryCode = true`，**由导入流水线直接剔除不入库，后续导入也不再加入**，仅写入 `excluded-missing-factory-code.csv` 留档。

3. **规则 3：缺失原厂编码或误填内部系统款号的记录永久剔除**
   - 判定条件（非金缮记录满足任一即触发）：
     - `供应商款号` 为空；
     - `供应商款号` 实为上游 ERP 内部系统款号（匹配 `INTERNAL_SYSTEM_CODE_RE`：`AST\d{5,}`、`LS\d{4,}`、`(?:0P|OP|OQ)\d[A-Z0-9]{5,}`、`BQ0[A-Z0-9]+`，如 `LS23113`）。
   - 处理：标记 `missingFactoryCode = true`，**自动从商品目录中剔除且以后不再导入**，归档至 `excluded-missing-factory-code.csv`。

4. **规则 4：常规脏后缀剥离**
   - 对非金缮且具备有效原厂编码的 `供应商款号`（NFKC 归一 + 大写 Trim 后），剥离上游人工追加的年份与渠道后缀：
     ```js
     // 仅剥离经实测验证的上游批次/供应商后缀，避免误伤型号自带的合法编码
     const DIRTY_SUFFIX_RE = /[-！!](?:22|222|23|24|25|26|27|1|2|DL|D|OLD|S)$/i;
     ```
   - 示例：
     - `TSCALX2-DL`、`TSCALX2`、`TSCALX2！22` → 全部归一为 `canonicalSpu = 'TSCALX2'`
     - `ENCPGG1-22`、`ENCPGG1`、`ENCPGG1-DL` → 全部归一为 `canonicalSpu = 'ENCPGG1'`

### 4.3 多行合一时的商品主档优选策略

当同一 `canonicalSpu` 聚合了 `K` 行（`K >= 1`）上游记录时：
1. **组内排序（决定默认首屏显示哪一组）**：
   - 按 `(可用 === '是' DESC, Number(年份) || 0 DESC, 修改时间 DESC, 无脏后缀优先)` 排序；
   - 排第 1 位的记录标记为 `is_primary = 1`（即销售端默认未展开时显示的那 1 个系统款号 + 1 个供应商款号）。
2. **干净品名优选**：
   - 优先从最新年份记录中选取**不含** `AST200...` / `LS1...` / `LS2...` / `！` 拼接尾巴的中文品名；
   - 若选中的品名带有 `！ENCPGG1-25` 或 `-LS24347` 尾巴（如 `海豚香插！ENCDPH0-25`），自动清洗剥离 `！` 及其后编码后缀，得到干净品名 `海豚香插`。
3. **售价取值**：
   - `product_variants.price` 取排序第 1 位（最新批次）的有效非零 `标准价`；
   - 每条历史/其他渠道记录各自的 `标准价` 完整保留在 `variant_upstream_codes.standard_price` 中。

---

## 5. 后端接口、双向检索与安全脱敏契约

### 5.1 双向宽容检索（`functions/repositories/ProductRepository.js`）

**现状缺陷修复**：当前 `ProductRepository.buildProductFilterClause` 在 `products_fts` 存在时仅执行 `p.rowid IN (SELECT rowid FROM products_fts ...)`，无法搜到变体表及关联上游款号。

**改造方案**：
当 `filters.search` 非空时，同时构造归一化 token `normToken = normalizeLookupToken(filters.search)`，将过滤条件扩展为联合命中（任一满足即命中该唯一商品）：
1. 主表匹配：`products_fts MATCH ?`（无 FTS 时回退 `p.name / p.spu / p.series / p.product_code LIKE ?`）；
2. 变体编码匹配：`EXISTS (SELECT 1 FROM product_variants pv WHERE pv.product_id = p.id AND pv.status = 'active' AND (pv.sku LIKE ? OR pv.variant_code LIKE ? OR pv.supplier_sku LIKE ?))`；
3. **上游双码容错匹配**（走 `idx_vuc_system_code_norm` / `idx_vuc_supplier_code_norm` 索引）：
   ```sql
   EXISTS (
     SELECT 1 FROM variant_upstream_codes vuc
     WHERE vuc.product_id = p.id
       AND vuc.status = 'active'
       AND (
         vuc.system_code_norm LIKE ? ESCAPE '\'
         OR vuc.supplier_code_norm LIKE ? ESCAPE '\'
       )
   )
   ```
   > 搜索词既支持精确输入（如 `OQ6NU2620`、`TSCALX2-DL`），也支持模糊前缀/子串与跨符号容错输入（如 `tscalx2!22`、`AST20000031`）。

### 5.2 销售端接口与硬脱敏契约（`functions/lib/hono/routes/sales/products.js`）

严格延续 `sales/products.js` 白名单机制，新增辅助加载器 `loadSalesUpstreamCodesMap(db, variantIds)`（按 `SAFE_IN_CHUNK_SIZE = 80` 分块查询）：

#### 脱敏转换器（严禁泄露供应商与成本）

```js
function toSalesUpstreamCodeDto(row) {
  return {
    id: row.id,
    system_code: row.system_code || '',
    supplier_code: row.supplier_code || '',
    year: row.year || null,
    standard_price: row.standard_price != null ? Number(row.standard_price) : null,
    is_primary: Number(row.is_primary) === 1,
  };
}
```

- **绝对禁止出现在销售端响应中的字段**：`supplier_name`、`purchase_price`、`currency`（采购币种）、`remark`、`cost_price`、`suggested_purchase_price`。
- **`GET /api/sales/products`（商品浏览与搜索列表）**：
  - 每个商品列表项新增摘要字段：
    - `primaryUpstreamCode`: `{ system_code, supplier_code } | null`（首组默认查货码）
    - `upstreamCodeCount`: `number`（该商品拥有的款号总组数，如 `3`）
    - `matchedUpstreamCode`: 当请求含 `search` 且命中某条上游款号时返回 `{ id, code, field: 'system_code' | 'supplier_code', isFolded: boolean }`，否则为 `null`。
- **`GET /api/sales/products/:id`（商品详情）**：
  - 每个 `variant` 下新增 `upstream_codes: SalesUpstreamCodeDto[]`（已按 `is_primary DESC, year DESC, sort_order ASC` 排好序；第 `0` 项即为默认展示组，第 `1..N-1` 项为默认折叠组）。

### 5.3 管理端接口与审计契约（`functions/lib/hono/routes/manage/products/`）

1. **Zod Schema 扩展（`functions/lib/hono/schemas/product.js`）**：
   - 注意现有 `ProductVariantSchema` 启用了 `.strict()`，须显式声明 `upstream_codes`：
     ```js
     export const VariantUpstreamCodeInputSchema = z
       .object({
         id: z.string().optional(),
         system_code: z.string().trim().min(1, '系统款号必填').max(120),
         supplier_code: z.string().trim().max(120).nullable().optional(),
         supplier_name: z.string().trim().max(200).nullable().optional(),
         year: z.string().trim().max(16).nullable().optional(),
         currency: z.string().trim().max(10).optional(),
         purchase_price: z.number().nonnegative().nullable().optional(),
         standard_price: z.number().nonnegative().nullable().optional(),
         is_primary: z.boolean().optional(),
         sort_order: z.number().int().optional(),
         status: z.enum(['active', 'archived']).optional(),
         remark: z.string().trim().max(500).nullable().optional(),
       })
       .strict();
     ```
2. **读写与权限**：
   - `GET /api/manage/products/:id`：受 `requirePermission('products:read')`（或既有商品读权限）保护，在变体对象中返回完整 `upstream_codes`（管理端可见 `supplier_name`、`purchase_price`、`currency`、`remark`）。
   - `POST /api/manage/products` 与 `PUT / PATCH /api/manage/products/:id`：受 `requirePermission('products:manage')` 保护，走 `runIdempotentCommand`，在同一业务流内原子同步 `variant_upstream_codes`，遇到 `idx_vuc_active_system_code_unique` 唯一冲突时抛出 `ConflictError`（409，提示该系统款号已绑定在其他商品上）。
   - **库存与投影红线**：编辑或导入款号映射时，**绝不触碰或覆写已有变体的 `stock_quantity` / `inventory_balances.on_hand`**；写操作完成后先刷新 `product_projection`，再调用 `publishProductCacheEvent` 失效缓存，并经 `scheduleAuditEvent` 记录审计日志。

---

## 6. 前端 UI / UX 交互设计

### 6.1 销售端：商品详情页查货款号卡片

新增组件 `src/components/sales/SalesUpstreamCodesCard.vue`，挂载于 [SalesProductDetailView.vue](file:///Users/bjw/Code/KK-Image/src/views/sales/SalesProductDetailView.vue) 价格/库存区下方（规格参数上方）：

```mermaid
flowchart TD
    A["进入销售端商品详情页"] --> B{"upstream_codes 数量"}
    B -->|"0 组 (兼容普通旧商品)"| C["仅展示商品基础 SPU / SKU 复制"]
    B -->|"1 组"| D["默认直接展示这 1 个系统款号 + 1 个供应商款号\n(不渲染折叠按钮，零多余噪音)"]
    B -->|">= 2 组"| E{"URL query 是否携带 highlightCode\n且命中第 2..N 组折叠款号？"}
    E -->|"否 (常规浏览)"| F["默认仅展示第 1 组：\n[系统款号 · 一键复制]  [供应商款号 · 一键复制]\n下方显示：查看更多款号（还有 N-1 组）▾"]
    E -->|"是 (搜旧码/关联码进入)"| G["自动展开全部 N 组\n高亮刚搜命中的那个款号徽标\n其余关联款号全部平铺可直接复制"]
    F -->|"用户点击 查看更多款号"| H["平滑展开其余 N-1 组\n所有系统款号、所有供应商款号均可逐个单独点击复制"]
```

**具体交互细节约束**：
1. **默认态（收起）**：
   - 仅显示排在第 1 位的 1 组编码：左列 **`系统款号`** 复制块、右列 **`供应商款号`** 复制块（移动端窄屏可自适应为上下或双列大热区按钮，高度 `>= 44px`，等宽字体 `sales-editorial-mono`）。
   - 当总组数 `N > 1` 时，底部渲染展开按钮：`查看更多款号（还有 {N - 1} 组）▾`。
2. **展开态**：
   - 列出第 `2..N` 组，每组带轻量序号与批次年份/标价参考（如 `#2 · 2025 · ¥700`、`#3 · 2022 · ¥680`），**绝不显示任何供应商名称**。
   - **逐个独立复制**：每一组的 `系统款号` 与 `供应商款号` 都是独立按钮；点击任一按钮立即写入剪贴板，按钮右侧切换为绿色 `✓ 已复制`（1.6 秒后恢复或保留本会话轻标记），并弹出 Toast：`已复制 {code}，可切到上游系统粘贴查询`。
   - 若某条记录仅有 `系统款号` 而 `供应商款号` 为空，右侧显示只读占位 `—`，不可误点复制空串。
3. **搜索联动高亮**：
   - 从搜索页点击商品进入详情时，若当时搜索词命中了该商品的某个款号，路由携带 `?matchedCode=AST20000031`；
   - 若 `AST20000031` 处于第 `2..N` 组，`SalesUpstreamCodesCard` 自动设为展开态，并在该款号按钮上高亮边框与 `搜索命中` 标签，销售一眼就能看到同一商品下的 `OQ6NU2620`、`0P5MU2040`、`TSCALX2-DL` 等所有其他款号。

### 6.2 销售端：搜索页与商品卡片增强

涉及 [SalesSearchView.vue](file:///Users/bjw/Code/KK-Image/src/views/sales/SalesSearchView.vue)、[SalesCatalogView.vue](file:///Users/bjw/Code/KK-Image/src/views/sales/SalesCatalogView.vue) 与 `src/design-system/composed/sales/SalesProductCard.vue`：
1. 搜索框占位提示更新为：`搜索品名、款号、系统款号或供应商款号`（双语同步 `zh-CN` / `en`）。
2. 商品卡片信息区：
   - 当 `upstreamCodeCount > 1` 时，展示低饱和胶囊角标 `共 {count} 组款号`。
   - 当搜索结果返回 `matchedUpstreamCode` 时，在卡片摘要行提示：`命中款号 {code}`（若 `upstreamCodeCount > 1` 则追加 `· 点击查看其余 {count - 1} 组款号`），点击卡片把 `matchedCode` 传入详情页触发自动展开。

### 6.3 管理端：多款号维护入口

涉及 [ProductVariantTable.vue](file:///Users/bjw/Code/KK-Image/src/components/product/ProductVariantTable.vue) 及新增弹窗 `src/components/product/VariantUpstreamCodesModal.vue`（基于标准 `Modal` 原语）：
- 在变体行保留主 `供应商 SKU` 快捷展示的同时，提供 **`关联款号 ({count})`** 按钮，点击打开 `Modal` 维护该商品的全部 `(系统款号, 供应商款号, 供应商名称, 年份, 采购币种, 采购价, 标准价, 主推标记)` 列表，支持新增、删除、设为默认首屏主推组。

### 6.4 前端红线合规检查

- `.vue` `<script setup>` 保持纯 JS（不写 TS 专属泛型/类型注解），类型定义与归一化辅助函数放在 `.ts` / `shared/utils/`；
- 所有图标统一使用 `AppIcon`（严禁内联裸 `<svg>`）；所有弹窗统一使用 `Modal`；
- 受保护接口一律经 `useAuth().authFetch` / `authFetchJson`；
- 文案统一使用 `t('key', 'fallback')` 并同步补齐 `src/locales/zh-CN/{sales,product}.js` 与 `src/locales/en/{sales,product}.js`。

---

## 7. 本地数据清洗与图片去重压图配对流水线

为彻底规避运行时二进制 `.xls` 解析风险与 10.56 GB 大图传输瓶颈，提供离线 CLI 流水线 `scripts/upstream-import/`（分 3 个独立可重跑阶段，全部支持 `--dry-run`）：

```mermaid
flowchart LR
    XLS["伯俊导出表 (.xls / .xlsx)\n2,747 行"] --> S1["Stage 1: clean-and-merge\n款号清洗 + 多码归一 + 金缮隔离"]
    S1 --> JSON["merged-catalog.json\n(~1,850 普通款 + 46 金缮款)"]
    S1 --> REV["needs-review.csv\n(未提取出的少量 P21 行等)"]

    IMG["官方图片包 (10.56 GB / 5,231 张)"] --> S2["Stage 2: prepare-images\n去 3 倍镜像副本 + 转 WebP 压缩 + 主副图排序"]
    JSON --> S2
    S2 --> WEBP["本地压缩图包 (~300 MB / 1,732 张)"]
    S2 --> MISS["missing-images.csv\n(缺图清单 + 原表图片链接索引)"]

    JSON --> S3["Stage 3: sync-to-kklife\n幂等批量导入商品/款号映射 + R2 CAS 传图绑定"]
    WEBP --> S3
```

### 7.1 Stage 1：表格清洗与归并核对（`clean-and-merge`）

- 读取上游导出表，按第 4 节规则输出：
  - `merged-catalog.json`：每个商品含唯一 `canonicalSpu`、优选干净 `name`、`brand`、`category`、`series`、基准 `price`，以及完整的 `upstream_codes[]` 数组；
  - `excluded-missing-factory-code.csv`：记录所有因缺少原厂编码（无嵌入原厂码的 `P21...` 旧号、供应商款号为空或误填 `AST*`/`LS*` 等内部系统款号）而被永久剔除不入库的历史脏记录；
  - `merge-report.md` & `needs-review.csv`：列出所有多码合并明细、独立金缮商品及剔除审计摘要。

### 7.2 Stage 2：图片包去重、转码压缩与主副图排序（`prepare-images`）

1. **文件过滤与 3 倍镜像去重**：
   - 自动跳过 `._*`、`.DS_Store`、`Thumbs.db`；
   - 按归一化文件名跨 `Tout/`、`Collections/`、`Types/`、`Parfums/`、`Contenances/` 去重，**同名文件自动选取字节数最大（分辨率最高）的一份**（5,231 张 → 2,446 张唯一图）。
2. **款号配对（含前导零兼容与组合灯具兼容）**：
   - 解析文件名头部原厂款号（兼容 `CODE - [W][日期][1-2].jpg`、`CODE [01].jpg`、`CODE (Front).jpg`、`CODE_2.jpg`、`CODE1 & CODE2.jpg` 及 `CPBCLB01 ↔ CPBCLB1` 前导零归一）；
   - 同时从所在 `Collections/<CODE> (<French Name>)` 目录提取官方系列名补全 `series`。
3. **主副图自动排序**：
   - 优先级 1（设为主图 `is_primary = 1`）：纯正面单品图（无附加括号标签、序号为 `[1-N]` / `[01]` / `(Front)` / `-1`）；
   - 优先级 2（附图按序排列）：`[2-N]`..`[N-N]`、`[02]`..、`(Back)`、`(allumée)`、`(with Box)`、组合场景图（含 `&`）。
4. **本地压图转码**：
   - 将匹配到的 JPG / PNG / 20 张 BMP 统一转换为高画质 WebP（或高质渐进式 JPEG，长边上限 `1600px`，质量 `82`），单图从平均 `2.2 MB` 降至 `150–250 KB`，移动端销售页秒开。

### 7.3 Stage 3：幂等入库与图片绑定（`sync-to-kklife`）

- **按 `spu` + `system_code` 幂等 Upsert**：重复运行不产生重复商品、不覆盖已有变体实盘库存 `on_hand`；
- **图片上传走系统既有 R2 CAS（`blobs` SHA-256 去重）**：相同图片二进制绝不重复占用 R2 存储；
- **环境安全铁律**：默认仅允许写入本地开发环境（`--env local`）；任何针对 `preview` / `prod` 的导入操作必须先展示干跑统计并获得用户明确确认后方可执行。
- **Git 卫生**：在 `.gitignore` 中加入 `/excel/` 与本地临时构建产物目录，严禁含真实采购价的原始表格和图片包进入版本库。

---

## 8. 分阶段实施路线与验证门禁

### 8.1 实施阶段拆分

| 阶段 | 交付内容 | 涉及核心路径 |
|---|---|---|
| **Phase 1：数据层与归一化内核** | 1. 新增迁移 `migrations/0109_variant_upstream_codes.sql`<br>2. 同步 `scripts/init-database.sql` 与 `functions/types/entities.ts`<br>3. 实现 `shared/utils/upstream-code-normalizer.js` 及完整单元测试<br>4. 新增 `VariantUpstreamCodeRepository.js` 并改造 `ProductRepository.js` 双向检索 | `migrations/0109_variant_upstream_codes.sql`<br>`scripts/init-database.sql`<br>`functions/types/entities.ts`<br>`shared/utils/upstream-code-normalizer.js`<br>`functions/repositories/VariantUpstreamCodeRepository.js`<br>`functions/repositories/ProductRepository.js` |
| **Phase 2：后端接口与硬脱敏** | 1. 扩展 `functions/lib/hono/schemas/product.js`<br>2. 管理端商品详情/创建/更新接入 `upstream_codes` 读写、409 冲突守卫、审计与投影缓存刷新<br>3. 销售端列表与详情接口接入脱敏 `upstream_codes` 与 `matchedUpstreamCode`（补齐零隐私泄露单测） | `functions/lib/hono/schemas/product.js`<br>`functions/lib/hono/routes/manage/products/**`<br>`functions/lib/hono/routes/sales/products.js` |
| **Phase 3：销售端与管理端 UI** | 1. 销售端详情页 `SalesUpstreamCodesCard.vue`（默认 1 组 + 折叠更多 + 逐个单独复制 + 搜中自动展开高亮）<br>2. 销售端搜索页与卡片多码标识、命中提示与参数透传<br>3. 管理端变体关联款号维护 `VariantUpstreamCodesModal.vue`<br>4. `zh-CN` / `en` 双语词典同步 | `src/components/sales/SalesUpstreamCodesCard.vue`<br>`src/views/sales/SalesProductDetailView.vue`<br>`src/views/sales/SalesSearchView.vue`<br>`src/design-system/composed/sales/SalesProductCard.vue`<br>`src/components/product/VariantUpstreamCodesModal.vue`<br>`src/locales/{zh-CN,en}/**` |
| **Phase 4：清洗配图流水线与本地联调** | 1. `.gitignore` 忽略 `/excel/` 等本地数据目录<br>2. 实现 `scripts/upstream-import/` 3 阶段工具（清洗归并报告 + 图片去重压缩配对 + 本地导入）<br>3. 用真实 2,747 行表与图片包跑出干跑核对报告并在本地环境完成端到端浏览、搜索、复制验收 | `.gitignore`<br>`scripts/upstream-import/**` |

### 8.2 必跑质量门禁清单（依据 `AGENTS.md` §3.2）

- **数据库与后端门禁**：
  - `pnpm db:migrations:check-prefix`
  - `npx tsc --noEmit -p tsconfig.backend.json`
  - `node --no-experimental-strip-types --input-type=module -e "import('./functions/lib/hono/app.js')"`
  - `pnpm qa:check-audit-route-coverage`
  - `pnpm test:audit`
- **前端与全量单测门禁**：
  - `pnpm lint`
  - `pnpm typecheck:frontend`
  - `pnpm qa:check-design-system`
  - `pnpm qa:check-direct-protected-fetch`
  - `pnpm qa:check-i18n`
  - `pnpm test:unit:run`
  - `pnpm build`
