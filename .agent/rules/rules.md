---
trigger: always_on
---

# kk-life 项目规则入口（薄指针）

本项目为 **`kk-life v2.0.0`**——基于 Cloudflare Pages / Functions（Hono）+ D1 + R2 + KV 的全栈业务管理平台（覆盖商品/变体/库存/采购/订单与行级履约、客户管理、文件与共享空间、销售端、AI 助手、Durable Outbox 与操作审计），**不再是旧版匿名图床**。

## 单一真源（SSOT）

为避免多套 Agent 规则文件漂移，本文件仅作为入口指针，**所有架构事实、权威命令、门禁矩阵与工程红线一律以下列文档为唯一真源**：

1. **项目根规范**：[AGENTS.md](../../AGENTS.md) — 真实目录地图、按改动面必跑门禁、`pnpm` 与迁移口径、不可违背的工程红线与规范总索引。
2. **场景级可执行契约**：
   - 后端规范：[backend/index.md](../../.trellis/spec/backend/index.md)
   - 前端规范：[frontend/index.md](../../.trellis/spec/frontend/index.md)
   - 跨层与复用思考清单：[guides/index.md](../../.trellis/spec/guides/index.md)
   - 开发阶段与任务流转：[workflow.md](../../.trellis/workflow.md)

## 必须即时遵守的基础边界

- **语言边界**：与用户沟通、代码注释、产品与运维文档统一使用**简体中文**；`.trellis/spec/` 沿用其既有技术契约语言。
- **修改前先读真源**：动手修改代码前，先阅读目标模块真实源码与对应 `.trellis/spec/` 契约；接口契约以 `functions/lib/hono/routes/` 与 `schemas/` 为准，数据库 Schema 以 `migrations/` 为准，管理端功能元数据以 `src/config/admin-features.ts` 为准。
- **核心默认约束**：统一使用 `pnpm`；后端核心 API 收敛在 `functions/lib/hono/routes/`（纯 ESM `.js` + Zod + OPA + `AppError`/`c.json()`）；前端为单页应用（`index.html` → `src/main.ts`），图标统一使用 `AppIcon`，受保护接口走 `useAuth().authFetch`。
- **高危操作确认**：严禁未经用户明确确认对远端环境执行数据库迁移、页面部署或资源删除操作。
