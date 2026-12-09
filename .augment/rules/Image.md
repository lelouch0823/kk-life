---
type: "always_apply"
---

# kk-life 项目开发规范（薄指针）

本项目为 **`kk-life v2.0.0`**——基于 Cloudflare Pages / Functions（Hono）+ D1 + R2 + KV 的全栈业务管理平台（前端 Vue 3.5 + Vite 6 + Tailwind CSS v4，后端纯 ESM `.js` + Hono + OPA 鉴权）。

## 唯一真源（SSOT）

所有项目架构、目录结构、开发与测试门禁命令、数据库与安全红线均统一维护于以下文档，修改代码前请先查阅：

- **项目根入口**：[AGENTS.md](../../AGENTS.md)
- **后端规范索引**：[.trellis/spec/backend/index.md](../../.trellis/spec/backend/index.md)
- **前端规范索引**：[.trellis/spec/frontend/index.md](../../.trellis/spec/frontend/index.md)
- **跨层思考清单**：[.trellis/spec/guides/index.md](../../.trellis/spec/guides/index.md)

## 基础约定

- **沟通与注释语言**：统一使用**简体中文**（`.trellis/spec/` 沿用其既有技术契约语言）。
- **包管理器**：统一使用 `pnpm`，严禁混用 `npm install`。
- **远端高危操作**：未经用户明确确认，禁止执行远端 D1 迁移、远端部署或云资源删除。
