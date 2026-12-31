<!-- TRELLIS:START -->
# Trellis Instructions

These instructions are for AI assistants working in this project.

This project is managed by Trellis. The working knowledge you need lives under `.trellis/`:

- `.trellis/workflow.md` — development phases, when to create tasks, skill routing
- `.trellis/spec/` — package- and layer-scoped coding guidelines (read before writing code in a given layer)
- `.trellis/workspace/` — per-developer journals and session traces
- `.trellis/tasks/` — active and archived tasks (PRDs, research, jsonl context)

If a Trellis command is available on your platform (e.g. `/trellis:finish-work`, `/trellis:continue`), prefer it over manual steps. Not every platform exposes every command.

If you're using Codex or another agent-capable tool, additional project-scoped helpers may live in:
- `.agents/skills/` — reusable Trellis skills
- `.codex/agents/` — optional custom subagents

## Subagents

- ALWAYS wait for all subagents to complete before yielding.
- Spawn subagents automatically when:
  - Parallelizable work (e.g., install + verify, npm test + typecheck, multiple tasks from plan)
  - Long-running or blocking tasks where a worker can run independently.
  - Isolation for risky changes or checks

Managed by Trellis. Edits outside this block are preserved; edits inside may be overwritten by a future `trellis update`.

<!-- TRELLIS:END -->

---

# 项目级工程指南（kk-life）

## 1. 项目定位、真源优先级与语言边界

- **真实定位**：本仓是 **`kk-life v2.0.0`**——基于 Cloudflare Pages/Workers + D1 + R2 + KV 的全栈业务管理平台（覆盖商品/变体/库存/采购/订单与行级履约、客户管理、文件与共享空间、销售端、AI 助手、Durable Outbox 与操作审计），**不再是旧版匿名图床**。
- **跨 Agent 真源优先级**：
  1. **规范入口**：`AGENTS.md`（跨平台根入口：架构地图、权威命令、工程红线、规范索引）与 `.trellis/spec/`（前后端场景级可执行契约，已全量激活）为唯一规范真源；`.agent/rules/rules.md`、`.augment/rules/Image.md` 与 `CLAUDE.md` 均已收敛为指向二者的薄指针。
  2. **代码与数据真源**：后端接口契约以 `functions/lib/hono/routes/` 与 `functions/lib/hono/schemas/` 为准；数据库 Schema 以 `migrations/` 为准；权限规则以 `policy/authz.rego` 与 `policy/metadata.json` 为准；管理端功能元数据以 `src/config/admin-features.ts` 为准。
- **语言边界**：与用户沟通、代码注释、产品与运维文档统一使用**简体中文**；`.trellis/spec/` 沿用其既有技术契约语言；所有路径、命令与技术标识符使用反引号标注。

---

## 2. 架构与目录地图

### 2.1 Web 前端（`src/`）

- **技术栈与入口**：Vue 3.5（`<script setup>`）+ Vite 6 + Tailwind CSS v4（`@tailwindcss/vite` + `src/styles/main.css`）+ Vue Router 4 + `vite-plugin-pwa`；单页入口为 `index.html` → `src/main.ts` → `src/App.vue`（**已无 `src/pages/` 多页目录**）。
- **路由与管理端骨架**：
  - `src/config/admin-features.ts`：管理端功能**单一真源**，统一派生路由、Sidebar、CommandPalette 与权限元数据。
  - `src/router/index.ts`：全站路由（`/login`、公开 `/gallery/:token` 与 `/space/:token`、销售端 `/sales/*`（统一经 `/login` 认证）、管理端 `/admin/*`）。
  - `src/layouts/AdminLayout.vue`：管理后台布局外壳，使用 `<keep-alive :max="10">` 按 `:key="route.path"` 缓存视图。
- **Design System 与 Token 层级**：
  - Token 层：`src/styles/tokens/`（`primitive.css`、`semantic.css`、`themes.css`、`motion.css`、`charts.css`），由 `src/styles/main.css` 统一引入。
  - 原语层：`src/components/ui/`（`AppIcon`、`AppButton`、`AppInput`、`AppTable`、`Select`、`Modal`、`Lightbox` 等基础原语）。
  - 组合与页面壳层：`src/design-system/composed/`、`src/design-system/patterns/` 与 `src/design-system/toneContract.ts`（重导出自 `src/utils/tone-contract.ts`）。
- **状态管理、网络与 i18n**：
  - 无 Pinia/Vuex；全局状态由模块级单例 Composables 管理（`useAuth`、`useAccessControl`、`useI18n`、`useTheme`、`useToast`、`useNotifications`、`useUploadQueue`、`useAI`、`useAppRefreshBus` 等），局部业务列表经 `src/composables/useResource.ts` 管理。
  - 底层传输位于 `src/utils/http-core.ts`、`src/utils/idempotency.ts`、`src/utils/app-error.ts`；双语词典位于 `src/locales/zh-CN/` 与 `src/locales/en/`。
- **TS/JS 混编现状**：`composables/`、`utils/`、`config/`、`router/` 主力为 `.ts`，部分 `.vue` SFC 已启用 `<script setup lang="ts">`（`eslint.config.js` 已为 `.vue` 配置 `parser: { ts: tseslint.parser }`）；未标注 `lang="ts"` 的 `.vue` 保持纯 JS 语法，词典与少量遗留工具为 `.js`。

### 2.2 后端（`functions/`）与 Cloudflare 运行时

- **边缘入口与路由分工**：
  - `functions/_middleware.js`：Sentry Pages 接入，以及非 `/api/*` 的 `/admin*` 页面级 JWT 拦截。
  - `functions/api/[[route]].js` → `functions/lib/hono/app.js`：**全部核心业务 API 均已收敛至 Hono 主路由**（`functions/lib/hono/routes/manage/`、`sales/`、`v1/`）。全局中间件顺序：`logger` → `traceIdMiddleware` → `cors` → `secureHeaders` → `csrfOriginGuardMiddleware` → `/api/*` `rateLimitMiddleware` → `/api/{v1,manage,sales}/*` `authMiddleware` → 路由级 `requirePermission`（OPA WASM）或 `salesAuthMiddleware`。
  - **保留的 Pages 文件式路由**（位于 Hono 中间件链之外，须自行处理鉴权、限流与响应头安全）：
    - 文件分发：`functions/file/[id].js`、`functions/file/_middleware.js`
    - 公开分享与基础端点：`functions/api/gallery/[token].js`、`functions/api/space/[token].js`、`functions/api/turnstile/verify.js`、`functions/api/ping.js`
    - 定时任务（`Authorization: Bearer <CRON_SECRET>`）：`functions/api/cron/{outbox,reconcile,reminders,backup,visual-index}.js`
    - SPA 重写：`functions/gallery/[[path]].js`、`functions/space/[[path]].js`、`functions/sales/[[path]].js`
- **分层职责**：`functions/lib/hono/routes/`（Zod 校验 + 鉴权 + 幂等 + 审计）→ `functions/services/`（领域编排、库存、Outbox、ERP，含 `functions/services/consumers/`）与 `functions/ai/`（AI 编排与流引擎）→ `functions/repositories/`（D1 参数化 SQL）→ `functions/lib/{authz,db,cache,hono}/`。
- **Cloudflare 绑定、Env Schema 与 Secrets**（单一真源：`functions/lib/config/env-schema.js`，配合 `wrangler.toml`、`.dev.vars.example`）：
  - **Bindings**（各环境不继承，须在每个 env 显式声明；`wrangler.toml` 顶层本地开发绑定已隔离为占位 ID 与独立 `-dev` 资源名，杜绝误执行 `--remote` 直击生产）：`DB`（D1）、`R2_BUCKET`、`R2_BACKUP_BUCKET`、`KV`、`AI_KV`、`AI`（Workers AI）。
  - **必需 Secrets**（通过 `.dev.vars` 或 Cloudflare Dashboard / `wrangler pages secret put` 注入，严禁入库及写入 `wrangler.toml [vars]`）：`BASIC_PASS`、`JWT_SECRET`、`PASSWORD_PEPPER`、`CRON_SECRET`、`ACTION_SLOT_ENCRYPTION_KEY`、`SETTINGS_ENCRYPTION_KEY`、`ERP_ENCRYPTION_SECRET`、`TURNSTILE_SECRET_KEY`、`AI_API_KEY`、`WECHAT_APPID`、`WECHAT_SECRET`、`SENTRY_DSN`、`CORS_ORIGINS`（按需）；生产与预览环境已在 `wrangler.toml` 配置 `ALLOW_MISSING_IDEMPOTENCY_KEY = "false"`。

### 2.3 共享层、数据层与辅助目录

| 目录 | 职责与定位 |
|---|---|
| `shared/utils/` | 跨前后端纯逻辑工具层（必须保持纯净，无框架/运行时耦合） |
| `migrations/` | D1 数据库 Schema 唯一真源（当前终态已同步至 `0133_`，新迁移按目录最大前缀顺序递增，提交前必经 `init-database-bootstrap-consistency.test.js` 全量规范化对拍） |
| `policy/` | OPA 鉴权策略真源（`authz.rego`、`metadata.json`、`tests/`），编译产物输出至 `functions/lib/authz/generated/policy-artifact.{js,wasm}` |
| `scripts/qa/` | 静态契约与工程门禁脚本（聚合入口 `pnpm qa:all`） |
| `test/`、`e2e/` | 后端/集成/real-api 测试套件（`vitest.real-api.config.js` 独立分层防假绿）与 Playwright E2E 冒烟测试 |
| `sdk/` | 由 `pnpm sdk:generate` 生成的 TypeScript 客户端，当前滞后于主业务，**严禁手改亦不可作为接口真源** |
| `minisales/` | 微信小程序子项目（已完成重构，纳入 `pnpm check:minisales` 与 `pnpm qa:check-minisales-ui-contract` 门禁） |

---

## 3. 权威开发、验证与门禁命令

### 3.1 包管理与日常开发

- **唯一包管理器**：统一使用 **`pnpm`**（`package.json` 声明 `pnpm@12.14.0`）；`package-lock.json` 已彻底移除，严禁执行 `npm install` 或重新生成 `package-lock.json`。
- **单仓配置文件**：`pnpm-workspace.yaml` 已作为正式版本受控配置（声明 `allowBuilds`、`minimumReleaseAgeExclude` 与安全 `overrides` 以适配 pnpm v12）；**严禁随意添加未评审的 `packages:` 字段**（避免牵动 `minisales/`）。
- **日常开发与构建**：
  - `pnpm dev`：仅启动 Vite 前端开发服务（`:3000`，代理 `/api`、`/file` 至 `127.0.0.1:8787`）。
  - `pnpm dev:all`：并行启动 Vite、本地 D1 迁移与 Wrangler Pages Dev（`:8787`）。
  - `pnpm build`：生产构建前端至 `dist/`；`pnpm start`：本地迁移并以 `dist/` 启动 Wrangler（`:8787`）；`pnpm dev:full`：`pnpm build && pnpm start`。
  - `pnpm lint:fix` / `pnpm format`：代码修复与格式化（`pnpm lint` 已全量覆盖 `src shared functions scripts test` 并接入 `typescript-eslint`；`pnpm format` 已覆盖 `src/`、`shared/`、`functions/`、`scripts/`、`test/`、`e2e/`、`sdk/`、`minisales/` 等）。

### 3.2 按改动面必跑门禁矩阵

| 改动面 | 必跑命令 | 关键说明 |
|---|---|---|
| **前端（`src/`）** | `pnpm lint`<br>`pnpm typecheck:frontend`<br>`pnpm test:unit:run`<br>`pnpm qa:check-design-system`<br>`pnpm qa:check-ui-icons`<br>`pnpm qa:check-direct-protected-fetch`<br>`pnpm qa:check-i18n`<br>`pnpm build` | `pnpm lint`（`eslint src shared functions scripts test`）已接入 `typescript-eslint` 全量覆盖 `.ts`/`.js`/`.vue`；`pnpm typecheck:frontend`（`vue-tsc --noEmit -p tsconfig.json`）校验前端 TS；`pnpm qa:check-i18n` 校验双语键完整性。 |
| **后端与 DB（`functions/`、`migrations/`、`shared/`）** | `pnpm lint`<br>`npx tsc --noEmit -p tsconfig.backend.json`<br>`pnpm test:unit:run`<br>`pnpm db:migrations:check-prefix`<br>`pnpm qa:check-db-guardrails`<br>`pnpm qa:check-dag-cycles`<br>`pnpm qa:check-hono-route-shadowing`<br>`node --no-experimental-strip-types --input-type=module -e "import('./functions/lib/hono/app.js')"` | `npx tsc --noEmit -p tsconfig.backend.json` 校验后端 `.ts` 类型声明；`pnpm qa:check-db-guardrails` 校验 9 条 D1/Workers/Outbox 编码红线；改动 `functions/` 导出或 barrel 后必跑纯 JS 运行时导入校验；Schema 变更同时经 `scripts/__tests__/init-database-bootstrap-consistency.test.js` 校验全量规范化 Schema 与 `entities.ts` `DatabaseTableRowMap` 一致性。 |
| **OPA 策略（`policy/`）** | `pnpm authz:policy:test && pnpm authz:policy:build` | 需在装有 `opa`（PATH、`scripts/bin/opa` 或 `OPA_BIN`；CI 已固定版本并做 SHA256 与 `git diff --exit-code` 产物防漂移校验）的环境执行，修改 `policy/authz.rego` 后必须重编并提交 `functions/lib/authz/generated/policy-artifact.{js,wasm}`。 |
| **写路由 / 审计 / 鉴权** | `pnpm qa:check-audit-route-coverage`<br>`pnpm test:audit` | `qa:check-audit-route-coverage` 采用 AST 路由 handler 块级四元组精准绑定检查并覆盖 Hono + Pages 文件式写路由；`pnpm test:audit` 直接执行即自动退出。 |
| **小程序（`minisales/`）** | `pnpm check:minisales`<br>`pnpm qa:check-minisales-ui-contract` | 校验微信小程序单元测试、TypeScript 类型与设计系统契约。 |
| **全仓静态门禁聚合** | `pnpm qa:all` | 一键串联迁移前缀、DB 守卫、审计覆盖、DAG 环路、Hono 路由遮蔽、设计系统、图标、直连 fetch、i18n 与小程序契约门禁。 |
| **SDK（`sdk/`、`scripts/generate-sdk.js`）** | `npx tsc --noEmit -p sdk/tsconfig.json` | 根 `package.json` 无聚合 `typecheck` 脚本，按改动面分别执行前端 `pnpm typecheck:frontend`、后端 `npx tsc --noEmit -p tsconfig.backend.json` 与 SDK `npx tsc --noEmit -p sdk/tsconfig.json`。 |
| **集成 / 安全 / 回归 / E2E** | `pnpm test`<br>`pnpm audit --prod`<br>`pnpm test:real-api:fast`<br>`pnpm test:real-api:blackbox` / `pnpm test:real-api:full-chain:blackbox`<br>`pnpm test:e2e`<br>`pnpm deploy:check` / `pnpm deploy:verify` | `vitest.config.js` 按 `unit-node`（后端/shared/脚本）与 `unit-jsdom`（仅 `src/`）分层提速，real-api 用例隔离至 `vitest.real-api.config.js`（0 skipped 噪音）；`scripts/run-real-api-tests.mjs` 强制断言 `executed > 0 && skipped === 0` 防假绿；CI 在独立 `integration` job 中启动 `:8787` 跑真实 HTTP 集成测试。 |

### 3.3 工具链注意项与远端操作边界

- **依赖安全与 pnpm v12 治理**：改动依赖后必跑 `pnpm audit --prod` 确保生产依赖 0 漏洞；`pnpm-workspace.yaml` 为正式受控配置（不再列为意外脏文件），严禁随意添加未评审 `packages:` 字段。
- **i18n 双语校验**：修改文案后运行 `pnpm qa:check-i18n`（及 `pnpm test:unit:run` 中的 `src/locales/__tests__/locale-parity.test.js`），确保 `zh-CN`/`en` 零缺失、零空值。
- **数据库迁移与远端部署铁律**：
  - 本地迁移使用 `pnpm db:migrate:local`。
  - 远端迁移优先 `pnpm db:migrate:preview` / `pnpm db:migrate:prod`（经 `scripts/d1-safe-migrate.mjs` 做重试与解析兜底，`:raw` 仅作应急直连）。
  - **严禁 Agent 未经用户明确确认对远端环境执行数据库迁移、页面部署或资源删除操作**。

---

## 4. 不可违背的工程红线

### 4.1 后端与 Cloudflare Workers 运行时

1. **纯 ESM `.js` 运行时**：`functions/` 生产代码必须为纯 `.js`（`tsconfig.backend.json` 仅覆盖类型文件、不校验 `.js`），严禁 `.js` 导入或重导出 `.ts`。
2. **Hono 路由契约**：新业务 API 一律落在 `functions/lib/hono/routes/`，使用 Zod 校验 + `requirePermission` + 抛 `AppError`（`functions/lib/hono/errors.js`）或返回 `c.json()`；`functions/api/utils/response.js` 仅限保留的 Pages 文件式路由使用。
3. **PBKDF2 硬上限**：Cloudflare Workers `workerd` Web Crypto 对 PBKDF2 强制硬上限 **`100,000`** 迭代（超出生产必抛 `NotSupportedError`），严禁配置超过 `100,000`。
4. **禁止无界状态与缓存瞬态错**：禁止无上限模块级可变全局状态（如无界缓存 `Map`）；严禁将 D1/KV 瞬态异常缓存为 `false` 导致永久降级。
5. **`waitUntil` 必须双层兜底**：调用时必须包裹 `try { c.executionCtx?.waitUntil(promise); } catch {}`，且异步 `promise` 自身必带 `.catch()`。
6. **流与内存资源卫生**：出站请求切模型或重试前必须取消未消费的 `response.body`（防止耗尽 Workers 并发出站连接）；列表与统计查询必须下推 SQL 聚合或加硬 `LIMIT`，禁止无上限拉全表进内存。

### 4.2 安全、OPA 授权与 AI 子系统

1. **OPA 8 角色模板、唯一主理人（Owner）与防自锁死铁律**：权限规则定义在 `policy/authz.rego` 与 `policy/metadata.json`（8 角色模板：`admin`/`manager`/`buyer`/`store_manager`/`sales`/`viewer`/`auditor`/`user`，按 `scope: global/store` 划分作用域，`admin` 为 `admin:full`，`orders:read` 与 `orders:manage` 读写分离；支持在全局角色模板基础上叠加白名单直授 `users.permissions`）；新增或调整权限时须同步核对 `requirePermission` 与 `functions/lib/hono/schemas/{member,user}.js` 角色枚举；修改 `policy/authz.rego` 后须在装有 `opa` 的环境执行 `pnpm authz:policy:test && pnpm authz:policy:build` 并提交 `functions/lib/authz/generated/policy-artifact.{js,wasm}`。全库由 `users.is_owner` 唯一部分索引约束至多 1 位全局主理人（Owner），以下 4 项为**仅主理人可执行的实时查库红线**（非 Owner 一律 403）：① 任免/管理 `admin` 账号及直授 `admin:full` / `users:write`（非 Owner 亦不得操作 Owner 或同级 `admin`）；② 凭密码经 `POST /api/manage/members/:id/transfer-ownership` 原子移交主理人（批尾挂 `buildActiveGlobalOwnerInvariantStatement(db)`）；③ 数据库覆盖恢复（`POST /api/manage/backups/:filename/restore`）；④ 删除历史备份（`DELETE /api/manage/backups/:filename`）。全站成员/用户写入口（`/api/manage/members`、`/api/v1/users`、`/api/manage/salespersons`）严禁修改当前登录本人的角色、直授权限、启用态或删除本人（前端编辑弹窗同步对 `isSelf` 锁定并省略受保护字段）；任何撤销、停用或删除活跃全局 `admin` 的写操作，除前置校验外必须在同一 `db.batch()` 末尾追加 `buildActiveGlobalAdminInvariantStatement(db)` 原子守卫防并发归零。
2. **口令 Pepper 与生产密钥 fail-closed**：全站用户、销售员及分享口令哈希统一使用 `env.PASSWORD_PEPPER || env.JWT_SECRET`；生产环境 JWT 与 ScopedToken 均须经 `assertProductionSecret`（`functions/api/utils/secret-guard.js`）fail-closed 校验。
3. **敏感字段严禁入 DTO**：`AI_API_KEY`、`webhook.secret`、`config.webhook_secret`、`spaces.password`、`folders.password` 等敏感值严禁在只读响应中回显，仅返回脱敏标记（如 `hasPassword`、`hasSecret`）。
4. **出站请求统一 SSRF 防护**：一切外部出站请求（Webhook、ERP、AI、外链文件代理）必经 `assertSafeExternalUrl` 与 `buildSafeExternalFetchOptions`（`functions/lib/hono/_shared/url-security.js`），禁止内网地址、禁止自动重定向、强制超时。
5. **文件分发安全**：`functions/file/[id].js` 必须先完成权限校验，对 MIME 执行去 `; charset=...` 与小写归一，对 HTML/SVG 等可执行高危类型强制 `Content-Disposition: attachment` 与 `X-Content-Type-Options: nosniff`。
6. **AI 执行层安全红线**：AI 工具调用与报表生成必须强制校验调用者 RBAC 权限；历史 `messages` 仅允许 `user` 与 `assistant` 角色（严禁接受客户端传入 `system`/`developer`/`tool`）；AI Action 敏感槽位写入 `ai_action_sessions.slots_json` 须经 `functions/ai/action-slot-crypto.js` Web Crypto AES-GCM 加密封装（缺密钥 fail-closed，严禁明文落库）；写操作确认提交必须使用状态 CAS 防重提。

### 4.3 D1 数据库、迁移与 Schema 治理

1. **迁移唯一真源**：Schema 一切以 `migrations/` 为准（当前终态同步至 `0133_`，新迁移按目录最大前缀递增；提交前必跑 `pnpm db:migrations:check-prefix` 与 `pnpm qa:check-db-guardrails`，严禁在 `scripts/migrations/` 新增 `.sql`）；`scripts/init-database.sql` 与 `functions/types/entities.ts`（含 `DatabaseTableRowMap` 全表映射）同步至最新终态并受 `scripts/__tests__/init-database-bootstrap-consistency.test.js` 全量规范化对拍（列/类型/非空/默认值/FK/CHECK/索引完整 SQL/触发器与视图体/78 条标准品类树种子行/TS 可空性）强约束（**仍以 `migrations/` 为 Schema 唯一真源**）。
2. **禁止破坏性父表重建**：**严禁**对被 `ON DELETE CASCADE`/`SET NULL`/`RESTRICT` 引用的父表执行 `DROP TABLE` 重建；含 `CREATE TRIGGER` 的迁移必须与非幂等 DDL 分离；FTS5 索引重建统一使用 `INSERT INTO xxx_fts(xxx_fts) VALUES('rebuild')`。
3. **D1 批处理与参数硬上限**：单次 `env.DB.batch()` ≤ 100 语句；单条 SQL 绑定参数 ≤ 100（含 N 个固定参数的 `IN` 块上限 `<= 100 - N`，推荐 ≤ 90 且逐块独立查询）；`executeBatchChunks`（`functions/lib/db/batch.js`）**跨块不原子**，聚合写与单条库存变更严禁跨块拆解。
4. **原子并发守卫**：乐观锁与容量校验必须下沉 SQL `WHERE` 或 `INSERT ... SELECT ... WHERE`，并紧跟 `SELECT json_extract(CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json' END, '$')`（或 `buildPreviousWriteAssertionStatement`）断言回滚（`malformed json` 统一映射为 409）。
5. **SQL 安全与默认软删除过滤**：全量参数化查询禁拼 SQL；动态 `UPDATE` 须在 Repository 维护显式 `ALLOWED_UPDATE_COLUMNS` 白名单；`files`/`folders` 读查询默认过滤 `is_deleted = 0`，普通订单读与统计默认过滤 `archived_at IS NULL`。
6. **D1 免费额度（5M 行/天共享）红线——严禁在免费模式下写读放大代码**：
   - **禁止高频子资源触发重型快照冷建**：`/file/:id` 等单页并发几十次的子资源端点严禁触发全库目录/图集快照冷建，只允许传 `{ allowBuild: false }` 仅读热缓存，未命中直接走单点索引查（几行读取），杜绝因 Workers 禁跨请求 Promise + KV 异步写导致的 20~50× 并发冷建雪崩。
   - **禁止快照构建夹带万行级大表扫表**：版本化 KV 快照构建 SQL 单次总扫描行数须严控在最小必需范围，严禁为了省 2~5 行的单点索引查（如 `FileDeliveryService` Tier 2 变体图查）而在快照里追加全表 `product_variants` / `variant_images` `UNION`（单次 2.2 万+ 行）；关联表可走主键覆盖扫描后在内存过滤，严禁冗余多表 `JOIN` 放大行数。
   - **代际化 KV 快照长 TTL + 禁止残缺毒化**：绑定 `CACHE_SCOPES` 代际号的只读快照，写变更已即时切 Key 零陈旧窗，KV TTL 应设为 `>= 3600s`（避免 10 分钟频繁自然过期）；快照构建子查询仅允许对明确 `no such table` 降级空数组，其他 D1 异常（如 `code: 7500`/超时）必须向上抛出，严禁把空分类/空关联写入 KV。
   - **防止 SQLite 驱动表反转与纯拼音误扫全表**：涉及 `*_fts`、`variant_upstream_codes`、`product_variants` 增量召回时，必须使用 `CROSS JOIN` 显式锁定高选择性过滤集（`products_fts` 或 `WITH matched AS MATERIALIZED (...)`）为外层驱动表，绝不可让 SQLite 先扫全表 `product_projection`；规范化大写编码列前缀检索优先使用 B-Tree 范围 `>= prefix AND < upperBound`（而非在默认大小写不敏感下失效 BINARY 索引的 `LIKE 'prefix%'`），纯拼音/无数字词禁止触发前导 `%` `LIKE` 全表扫描。详细反模式对照见 `.trellis/spec/backend/database-guidelines.md`。

### 4.4 库存、订单、幂等、Outbox 与 R2 CAS

1. **B1 库存单一写入者**：`inventory_balances.reserved` 仅由 `DemandService` 随订单状态机（`ORDER_RESERVATION_ACTIVE_STATUSES`）维护；行级履约只写 `order_lines`/`order_line_allocations`/`on_hand`；所有库存写入统一走 `functions/services/_shared/inventory-write-statements.js`，严禁对 `on_hand` 做 `MAX(0, ...)` 静默钳制；商品编辑与导入严禁覆写已有变体库存。
2. **商品读模型与缓存顺序**：商品状态以 `product_projection.active_variant_count` 为准，写操作完成后必须先刷新投影，再发商品缓存失效事件。
3. **资金/库存幂等与资源锁**：写命令统一经 `runIdempotentCommand`（`functions/lib/hono/routes/_shared/command-idempotency.js`），**注意 `onSuccess` 接收的是完整响应体**（如 `{ success, data }`）；写入 `in_flight` 预留后全链路必须在 `try/catch` 内兜底释放锁与预留；采购资源锁须对资源 ID 排序后加锁防死锁。
4. **Outbox 与写路由审计**：领域事件必须登记在 `functions/services/DomainEventCatalog.js`，核心写尽量同 batch 落 `domain_outbox` + `outbox_consumer_jobs`；所有写路由必须导出 `auditRouteDeclarations` 并调用 `scheduleAuditEvent`（避免滥用 `functions/lib/hono/_shared/audit-route-exclusions.js`）。
5. **R2 CAS 永久删除与 D1 流式备份**：永久删除须先按 `AND is_deleted = 1` 删除 `files` 行并以本请求实删行作为认领凭证，再扣减 `blobs.ref_count` 并在归零认领后删 R2；D1 备份必须排除 FTS5 虚表与影子表，R2 Multipart 分片上传（如大库备份 `functions/api/utils/backup-utils.js`）所有非末片必须严格等长（`>= 5MiB`）。

### 4.5 前端与 `shared/` 分层

1. **语法、文件与分层纯净性**：未声明 `lang="ts"` 的 `.vue` `<script setup>` 严禁混写 TS 专属语法；需要类型标注时显式使用 `<script setup lang="ts">` 或将复杂类型与逻辑下沉 `.ts`；禁止新增同名 `.js`/`.ts` 双份文件；`shared/utils/` 严禁反向导入 `functions/` 或 `src/`（受 `pnpm lint` WinterCG 规则强制校验）。
2. **管理端注册与 Keep-Alive 生命周期**：新增管理端功能必须先登记 `src/config/admin-features.ts`；`AdminLayout` `<keep-alive>` 视图内定时器、`MutationObserver` 与事件订阅必须用 `onActivated`/`onDeactivated` 成对启停（同时防首进重复拉取）；`AppErrorBoundary` 必传 `:reset-key="route.fullPath"`。
3. **受保护请求、流式与幂等**：受保护接口一律走 `useAuth().authFetch` / `authFetchJson`（非 2xx 直接抛 `AppError`，禁裸 `fetch('/api/manage/*')`）；长连接与 SSE 流须显式传 `timeout: 0` 并按请求序号或当前 controller 守卫 `finally` 竞态；逻辑重试复用 `createIdempotencyKey()`。
4. **Design System 与基础组件**：图标一律使用 `AppIcon`（禁业务内联 `<svg>`），浮层一律使用 `Modal`/`Lightbox`（禁裸 `fixed z-50`），样式统一用 Tailwind v4 + 语义 token 与 `tone-contract.ts`；表单防重由父组件控制 loading，`AppInput` 数字字段加 `numeric`，`AppTable` 行样式用 `:row-class`。
5. **Excel 引擎与依赖红线**：前后端 Excel 导入导出统一使用纯 JS 无 CVE 的 `write-excel-file/universal-single-thread` + `read-excel-file/universal-single-thread`（前端封装见 `src/utils/spreadsheet.ts`），**严禁重新引入 `xlsx` / `xlsx-js-style`**。
6. **前端安全、PWA 与 i18n**：所有 `v-html` 与 `blob:` HTML 必须经 `DOMPurify.sanitize` 或 `escapeHtml` 消毒；新开标签统一走 `src/utils/browser.ts` 的 `openInNewTab`；PWA 严禁缓存 `/api/*` 与 `/file/*`；i18n 禁 `t('k') || 'fallback'`，统一 `t('k', 'fallback')` 并双语同步 `zh-CN`/`en`。

### 4.6 工程卫生

- 严禁提交本地数据库（`*.db`、`lali.db` 及 `-shm`/`-wal`）、Python 缓存（`__pycache__/`、`*.pyc`）、`.dev.vars`、`wrangler.*.toml`、`dist/`、`.playwright-mcp/`、`test-results/`、本机私密配置（`.claude/settings.local.json`）以及已废弃的 `package-lock.json`；`pnpm-workspace.yaml` 为正式受控配置，修改须经评审且严禁随意添加未评审 `packages:` 字段。

---

## 5. 详细规范与文档按需索引

| 场景 / 问题域 | 权威参考文档 |
|---|---|
| 开发阶段流转与任务管理 | `.trellis/workflow.md` |
| 跨层数据流与代码复用思考清单 | `.trellis/spec/guides/index.md` |
| 后端目录结构、D1 数据库、错误处理与日志审计契约 | `.trellis/spec/backend/directory-structure.md`、`.trellis/spec/backend/database-guidelines.md`、`.trellis/spec/backend/error-handling.md`、`.trellis/spec/backend/logging-guidelines.md`（索引：`.trellis/spec/backend/index.md`） |
| 后端安全、商品投影、外链、归档与运行时加载契约 | `.trellis/spec/backend/quality-guidelines.md` |
| 前端组件、浮层、表单、表格、图表与 a11y 契约 | `.trellis/spec/frontend/component-guidelines.md` |
| 前端 i18n、authFetch、Toast、下载与批量操作契约 | `.trellis/spec/frontend/hook-guidelines.md` |
| 前端目录结构、状态管理、代码质量与类型门禁 | `.trellis/spec/frontend/directory-structure.md`、`.trellis/spec/frontend/state-management.md`、`.trellis/spec/frontend/quality-guidelines.md`、`.trellis/spec/frontend/type-safety.md`（索引：`.trellis/spec/frontend/index.md`） |
| 设计系统、视觉规范与 Token 治理 | `docs/design-system/MASTER.md` |
| 系统架构、数据库与接口参考 | `docs/architecture/README.md`、`docs/DATABASE_SCHEMA.md`、`docs/API_REFERENCE.md` |
| OPA 授权策略开发与编译指南 | `docs/developer-guide/authz-policy-system.md`（开发者总览：`docs/developer-guide/README.md`） |
| 环境变量、Secrets 与部署流程 | `docs/deployment/environment-variables.md`、`docs/deployment/README.md` |
