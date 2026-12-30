# Index 供应链智能化亮点与研发 AI 缺陷闭环

## Goal

为 Index 零售供应链平台（`kk-life` / `KK-Image`）落地 2 个业务侧核心亮点与 1 个独立研发效能侧闭环，全部拆分为 3 个可独立验收、逐个交付的子任务（按 `1 → 2 → 3` 顺序推进）：
1. **预订单「双阶段智能预审」**：标准 SKU 走纯代码确定性规则前置校验（零大模型）；无标客户实拍图预订单走事务内 DomainOutbox 异步视觉向量归并与三档 Fail-Closed 置信度分流。
2. **海外买手店「动态采购意见卡」**：嵌入采购审批/补货界面旁的只读决策卡，融合确定性补货基线与跨语种海外一手情报（强制附经代码硬校验的原文溯源链接），全程静默降级不阻塞主审批流。
3. **跨部门 AI 缺陷三路分诊与双卡点人机协同修复（HITL）**：独立于主业务的仓内研发工具链（`tools/defect-triage/` + GitHub Actions），支持 Webhook 归集、AI 三路分诊、卡点一人工确认根因、`git worktree` 隔离沙箱 TDD + 高危目录写保护 + 超重试熔断 + 全量 CI 门禁、卡点二仅提 PR 人工合并。

## Requirements

### 子任务 1：预订单「双阶段智能预审」（`preorder-dual-stage-triage`）
1. **阶段一：标准 SKU 预订单确定性前置校验（零大模型、软预警不阻断下单）**
   - 统一纯确定性校验服务（`PreorderRuleCheckService`），同时供销售提报实时预览（`POST /api/sales/orders/precheck`）与管理端审核复核（`GET /api/manage/orders/:id/precheck` 或整合入预审接口）调用。
   - **三项硬检查**：
     - ① **其他门店可调拨现货提醒**：查询 `store_inventory_balances` 关联 `stores`（排除当前下单门店，仅纳 `is_active = 1 AND has_local_inventory = 1 AND share_inventory_to_peers = 1` 的门店）；销售端遵循门店跨店可见策略且绝不返回成本/供应商字段。
     - ② **MOQ / 步长 / 箱规校验**：复用 `shared/utils/purchase-order-constraints.js` 对 `product_variants (moq, order_step, pack_size)` 校验，输出合规状态与建议采购/提报数量 `suggestedQuantity`。
     - ③ **交期红线预警**：基于 `deadline_date` 对比确定性采购交付前置期（支持商品/变体/配置默认前置期天数，如缺省 7 天），输出剩余可用天数、红线等级（`ok` / `warning` / `redline`）与原因说明。
   - 前端接入：销售提报页（`SalesFormView.vue` / `SalesPreorderBagDrawer.vue`）实时软预警卡片（支持一键采纳 MOQ 建议数量）；管理端订单审核详情页同步复核展示。
2. **阶段二：无标客户图文预订单 Outbox 异步视觉向量归并（AI 多模态 + Fail-Closed）**
   - **触发条件与事务一致性**：提交预订单时若存在无 `variant_id`（无标）且含实拍图片（`main_image_id` 或附件 `fileIds`），在建单同一原子 D1 Batch 内写入领域事件 `preorder_visual_triage_requested` 至 `domain_outbox`，主建单接口秒返回不阻塞。
   - **异步消费者与 Content Hash 缓存**：新增 Outbox 消费者 `preorderVisualTriage`（注册于 `DomainOutboxConsumers` Stage 3），从 R2 读取实拍图字节 → 复用 `VisualSearchService` 的 SHA-256 Content Hash KV 缓存防重复向量推理 + R2 Int8 精确余弦检索（受配额硬熔断保护）。
   - **四条采购线索聚合**（严格限于具备管理/采购权限的接口，销售端 DTO 零暴露）：
     1. 历史同款采购底价（复用 `PurchaseOrderRepository.getLastPurchasePricesByVariant` 及历史采购最低/最近价）
     2. 原供应商（`purchase_orders.supplier` + `variant_upstream_codes.supplier_name` / `supplier_code`）
     3. 可调拨现货（跨店 `store_inventory_balances` + 全局 `inventory_balances.available`）
     4. 跨店同款合单线索（其他门店/订单中同候选变体或同 `content_hash` 的未采购活跃预订单汇总）
   - **三档置信度分流（Fail-Closed）**，落盘新表 `preorder_visual_triage_results`（附 `content_hash`、`confidence_tier`、`top_score`、`candidates_json`、`status`、`reviewed_by`、`resolved_variant_id`）：
     - `high`（如 `score >= 0.85`）：建议直接关联历史款（仍须人工点确认，不自动拍板）；
     - `medium`（如 `0.65 <= score < 0.85`）：推送 Top-3 候选对比卡片给采购肉眼确认；
     - `low`（`< 0.65` 或索引不可用/检索失败）：转新供应商寻源（`new_sourcing`），绝不自动拍板。
   - **人工确认原子回写**：采购在管理端审核页点击“确认关联该历史款”时，走带幂等与并发 CAS 的原子 D1 Batch，将无标预订单（及对应 `order_lines`）回写绑定为目标 `product_id` / `variant_id`，同步重算需求投影与 `preorder_visual_triage_results.status = 'linked'`，并支持一键标记“转新供应商寻源（`sourcing_confirmed`）”与手动重跑检索。

### 子任务 2：海外买手店「动态采购意见卡」（`overseas-buyer-advice-card`）
1. **内部确定性基线算法（纯代码，零大模型）**
   - 独立纯计算模块（`shared/utils/procurement-baseline.js` + `ProcurementAdviceService.js`）：结合近 30/60 天门店及全站动销速度、现存量（`on_hand` / `reserved` / `available`）、在途采购量（`in_transit_qty`）、当前未满足需求缺口，以及确定性季节/气候系数（基于当前月份与品类季节属性映射表），输出 `baselineQty`、覆盖天数、安全库存与完整可解释拆解明细。
2. **海外跨语种一手情报（混合采集 + 代码级溯源防幻觉 + KV 缓存）**
   - 数据源治理：新增品牌/商品关注源配置表 `procurement_intel_sources`（白名单海外品牌官网、买手平台 URL，支持语言标注 `en`/`ja`/`fr` 与启用开关），并预留可插拔外部搜索 Provider 适配器（环境变量开启时自动补充搜索候选 URL）。
   - 安全抓取与提炼：所有外网请求必经 `assertSafeExternalUrl` + `buildSafeExternalFetchOptions`（禁内网、禁自动重定向、硬超时如 5s）；抓取正文切片交现有 `functions/ai/provider-client.js`（受硬超时控制）做英/日/法跨语种结构化提取，提炼关键信号（如主推/上新、折扣力度、断码情况、价格锚点）。
   - **强制原文溯源校验**：代码层强制校验 LLM 返回的每条结论的 `sourceUrl` 必须精确属于本次真实抓取的 URL 集合，不合法或无溯源链接的条目直接丢弃，杜绝幻觉伪造链接。
   - **KV 缓存与静默降级兜底**：情报结果按 `product/variant + sourceHash` 写 KV 缓存（如 6h TTL）；任何抓取失败、搜索不可用、模型未配置或超时均静默捕获，返回 `intelStatus: 'degraded' | 'unavailable'` 与完整内部确定性基线，绝不抛 5xx 阻塞采购审批。
3. **只读 UI 集成**
   - 在采购建议抽屉（`PurchaseOrderSuggestionsDrawer.vue`）与采购单审批/详情抽屉（`PurchaseOrderDetailDrawer.vue`）旁嵌入只读「动态采购意见卡」组件，清晰区分“确定性基线算账”与“海外跨语种情报（带可点击原文溯源链接）”，支持静默降级态与折叠隐藏。

### 子任务 3：跨部门 AI 缺陷三路分诊与双卡点 HITL 工作流（`defect-triage-hitl-workflow`）
1. **仓内独立引擎 `tools/defect-triage/`（零侵入主业务运行时）**
   - **Webhook 归集层**：轻量 Node HTTP 接收器（含 HMAC-SHA256 签名验证、请求体大小上限、工单 ID 幂等去重、支持通用 JSON / 飞书 / 企微 / GitHub Issue 适配）。
   - **AI 三路分诊器**：结合仓内文档与静态代码索引（只读扫描路由/服务/页面映射）输出结构化分诊结果：
     - `usage_inquiry`（操作咨询）：引用仓内文档生成直接回复；
     - `feature_request`（新需求）：结构化整理后归档至需求池（GitHub Issue `enhancement` 或本地状态存储）；
     - `suspected_bug`（疑似 Bug）：生成含定位文件、调用链推理、复现假设与风险评估的**根因卡片**，进入 **HITL Gate 1** 等待研发人工确认。
   - **双人工卡点 + 隔离沙箱 TDD 执行器**：
     - **卡点一（Root Cause Gate）**：必须存在显式人工放行凭证（GitHub Issue 标签 `hitl:approved-fix` 或审批状态文件），否则严禁进入修复流程。
     - **隔离沙箱（`git worktree`）**：在独立临时 worktree/分支中执行，不污染主工作区。
     - **强制先红后绿 TDD**：① 先生成复现失败单测并运行 Vitest，**硬断言其确实失败**；② 生成最小补丁；③ 运行**高危目录写保护检查**（硬拦截 `policy/**`、`migrations/**`、`.github/workflows/**`、`wrangler.toml`、`package.json`、`pnpm-lock.yaml`、`.env*` 等路径）；④ 运行复现单测转绿 + 关联单测 + `pnpm lint` + `pnpm qa:all` 门禁。
     - **超重试自动熔断**：设定硬重试上限（默认 `maxRetries = 3`），每次失败回传错误摘要迭代，超限自动熔断、落盘诊断报告、自动清理 worktree 并通知人工接管。
     - **卡点二（PR Merge Gate）**：仅推送修复分支并创建待 Review PR（附根因卡、TDD 先红后绿日志、Diff 与 CI 检查报告），**严禁自动合并**。
2. **GitHub Actions 双卡点工作流**
   - 新增 `.github/workflows/defect-triage-hitl.yml`，编排 Issue 创建触发分诊、人工打 `hitl:approved-fix` 标签触发卡点一后沙箱修复与开 PR，确保人类把关双卡点落地。

## Decision (ADR-lite)

- **Context**：三个亮点覆盖 D1/Outbox 主业务、外网情报与 AI 推理、独立研发效能工具链，需在符合 `kk-life` 严苛门禁（D1 免费读行预算、销售端成本零泄露、SSRF/Fail-Closed、高危路径保护）的前提下实现真实可运行交付。
- **Decision**：
  1. 拆为 3 个独立子任务按 `1 → 2 → 3` 顺序逐个实施并完整验绿；
  2. 模块 1 阶段一采用软预警不阻断，阶段二人工确认后原子回写无标订单绑定历史 SKU/变体并触发需求重算；
  3. 模块 2 采用“商品/品牌白名单海外 URL + 可选外接搜索 Provider + 代码级 `sourceUrl` 溯源强校验 + KV 缓存 + 超时静默降级”；
  4. 模块 3 独立落在 `tools/defect-triage/` + `.github/workflows/defect-triage-hitl.yml`，彻底解耦主业务运行时。
- **Consequences**：每个子任务都有清晰回滚面与独立测试套件，不拖慢或破坏既有核心交易链路；需要注意新增表迁移严格遵守 `init-database-bootstrap-consistency.test.js` 全量一致性对拍，且双语 i18n（`zh-CN` / `en`）与 OPA 权限同步到位。

## Acceptance Criteria

- [x] 子任务 1 完成并通过代码与门禁（全量单测仅 2 个纯净 HEAD 基线环境失败，非本任务引入）：`pnpm lint`、`pnpm typecheck:frontend`、`npx tsc --noEmit -p tsconfig.backend.json`、`pnpm test:unit:run`、`pnpm qa:all`、`pnpm build`
- [x] 子任务 2 完成并通过全量单测（除上述 2 个基线环境失败外零新增失败）、静态门禁、类型检查与构建
- [x] 子任务 3 完成并通过自身测试套件（52 用例，含 Webhook 验签/限长/幂等、三路分诊、高危目录与符号链接写保护、临时 git 仓真实 worktree TDD 先红后绿、假红灯拒绝、超重试熔断清理、双卡点门控、PR 永不合并）与主仓门禁（全量单测除 2 个纯净 HEAD 基线环境失败外零新增失败）

## Out of Scope

- 不对远端 Cloudflare 生产/预览环境执行 D1 迁移或 Pages 部署（仅完成本地验证与代码准备）
- 模块 2 不内置任何第三方付费搜索引擎密钥（仅提供标准适配器与环境变量配置）
- 模块 3 不允许任何路径绕过卡点一/卡点二或自动合并 PR

## Subtasks

- 子任务 1：`preorder-dual-stage-triage`（预订单双阶段智能预审）
- 子任务 2：`overseas-buyer-advice-card`（海外买手店动态采购意见卡）
- 子任务 3：`defect-triage-hitl-workflow`（跨部门 AI 缺陷三路分诊与双卡点 HITL 工作流）
