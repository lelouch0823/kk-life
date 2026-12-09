# CLAUDE.md

This file provides guidance to Claude Code (`claude.ai/code`) when working in this repository.

## 项目概述与唯一真源（SSOT）

本项目为 **`kk-life v2.0.0`**——基于 Cloudflare Pages / Functions（Hono）+ D1 + R2 + KV 的全栈业务管理平台（包含 `minisales/` 微信小程序子应用）。

- **语言边界**：与用户沟通、代码注释、产品与运维文档统一使用**简体中文**；`.trellis/spec/` 沿用其既有技术契约语言。
- **项目级规范唯一真源**：项目架构地图、目录职责、权威命令与必跑门禁、Cloudflare 绑定与 Secrets、不可违背的前后端工程红线全部收敛在 [AGENTS.md](AGENTS.md)，不再在本文件重复维护。
- **场景级可执行契约**：编写或审查代码前，按改动层级查阅：
  - 后端规范：[backend/index.md](.trellis/spec/backend/index.md)
  - 前端规范：[frontend/index.md](.trellis/spec/frontend/index.md)
  - 跨层与复用思考清单：[guides/index.md](.trellis/spec/guides/index.md)
  - Trellis 任务流转：[workflow.md](.trellis/workflow.md)

## 行为准则

### 先思考再编码
- 不确定时先问，不要假设
- 存在多种方案时，列出选项让开发者选择
- 发现更简单的方案时主动提出

### 简洁优先
- 只写被要求的功能，不做多余抽象
- 单次使用的代码不需要抽象层
- 自检：资深工程师会觉得过度复杂吗？是就简化

### 精准修改
- 只改必须改的，不顺手重构相邻代码
- 保持现有代码风格，即使你偏好不同写法
- 只清理自己引入的死代码，已有的提一下但不删

### 目标驱动
- 多步骤任务先列计划，每步带验证方式
- “添加验证” → “先写测试，再让测试通过”
- “修复 bug” → “先写复现测试，再修复”

## Claude Code 专属实操提示

- **遵循 Trellis 工作流**：优先结合 `.claude/skills/` 与 `/trellis:*` 命令加载任务上下文、执行自检与沉淀规范。
- **本地验证防坑**：
  - 遵循 [AGENTS.md](AGENTS.md) 中的按改动面门禁矩阵；`pnpm test:audit` 已内置 `run` 子命令，直接执行即自动退出（不再需要附加 `CI=1`）。
  - 本地 loopback 开发模式下，Worker 重启会终止未完成的 `waitUntil` 回调；执行 `real-api` 事件驱动测试时使用 `processOutbox()` 或通过 `/api/cron/outbox` 手动触发排空。
- **仓库卫生与高危边界**：
  - 本机专属配置 `.claude/settings.local.json` 与已废弃的 `package-lock.json` 严禁提交入库；`pnpm-workspace.yaml` 已作为正式版本受控的单仓配置文件（声明 `allowBuilds`/`overrides` 适配 pnpm v12），修改须经评审且严禁随意添加未评审 `packages:` 字段。
  - **严禁**未经用户明确确认执行远端数据库迁移（`pnpm db:migrate:preview` / `pnpm db:migrate:prod`）、远端部署（`pnpm deploy:*`）或云资源删除操作。
