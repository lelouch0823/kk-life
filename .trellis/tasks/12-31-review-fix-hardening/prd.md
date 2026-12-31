# 审查发现全量修复与安全加固 PRD

## 范围
针对 `3a9cf932..90543a9f` 七维度独立代码审查确认的问题全量修复：
1. 子任务 1/2 后端与前端：订单编辑级联清预审数据丢失、单品采纳表单重置与交期漏报、默认 buyer 无队列 UI 入口、合单/候选线索截断与 SQL 驱动表、租约超时与 backfill 配额池隔离、refresh 冷却与负缓存、商品聚合活跃变体过滤、预检截断透明化、CRT MOQ 无解 null 契约、提示词注入 XML 边界与引用子串校验、no such column 不再静默吞错、错误码白名单与双语 i18n/Prettier/外链 a11y 修复。
2. 子任务 3 HITL 工具链：Gate 1 根因卡来源/归属/未编辑/时间校验与分页、沙箱子进程密钥白名单与 persist-credentials false、沙箱基于 baseSha 的前后置审计与禁内嵌 commit、保护 scripts/setup/config 全通配、Webhook 两阶段去重失败可重投与超时中止、红灯 127/超时排除、同内容重跑分诊不作废审批、状态常量落库完整、CLI stdout 恒为 JSON 与 Gate 1 优先、多进程文件锁去重与 AI 超时预算对齐。

## 验收标准
- pnpm lint、eslint tools、前后端 typecheck、qa:all、test:audit、test:mocha、build 全绿；
- 新增针对性回归测试全过，全量单测除已知 2 个纯净 HEAD 基线环境失败外零新增失败；
- 不改 policy/authz.rego 的 buyer 订单隔离策略，不 push、不做远端迁移/部署；本地提交不 amend。

## 完成记录（2026-12-31）
- 已由三路独立实施子代理（后端业务、纯前端、HITL 工具链）与主线程交叉整合完成全部审查修复项；另排除 2 条经核实不适用的建议（`products` 表无 `status` 列故不加 `p.status` 过滤；`product_line` 全新行主键允许保留，仅拦截被他单占用主键）。
- 主线程补充闭环项：后端 `PREORDER_TRIAGE_ERROR_REASON_CODES` 白名单与前端 20 个 `errorReason` 词典键 1:1 对拍；`normalizeProvenanceUrl` 对齐 WHATWG（UTF-8 编码、点段折叠、端口前导零、严格拒绝空白/userinfo）；`c.req.raw.signal` 外部断开取消透传 LLM；`OrderLineSchema`（创建）与 `OrderUpdateLineSchema`（更新）隔离且主键归属校验；`visualTriageSummary.capped` 预算未入队行数透明提示；面板 locale 时间格式与标点/UUID 显示清理；Prettier 安全格式化与 `AGENTS.md`/Spec 同步。
- 验证：`pnpm lint`、`npx eslint tools`（0 warning）、`typecheck:frontend`、后端 `tsc`、`qa:all`、`test:audit`（99）、`test:mocha`（26）、`build`、运行时 app 导入、两个 workflow YAML/bash -n/heredoc JS `node --check` 全部通过；全量 `test:unit:run` 5055 通过，仅 2 个已知纯净 `HEAD` 基线环境失败，零新增失败。
