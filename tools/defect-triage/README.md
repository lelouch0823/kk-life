# 跨部门 AI 缺陷三路分诊与双卡点 HITL 工作流

本目录是**独立于主业务运行时**（Cloudflare Pages / Workers / Hono 主应用完全不加载本目录）的仓内研发效能工具链，**零第三方 npm 依赖**（纯 Node 内置模块，Node >= 20）。

## 1. 工作流总览与不可绕过的边界

```text
Webhook（HMAC-SHA256 + 大小上限 + 幂等） / GitHub Issue
                  │
                  ▼
        AI 三路分诊（triage.mjs）
  ┌───────────────┼───────────────────┐
  ▼               ▼                   ▼
usage_inquiry  feature_request   suspected_bug
操作咨询        新需求入池          生成「根因卡」（含哈希 rootCauseHash）
（附真实文档    （本地需求池/       状态：awaiting_gate1_approval
 引用回复）      enhancement）              │
  结束            结束                    ▼
                        ┌─────────────────────────────────┐
                        │ 卡点一（Gate 1：Root Cause Gate） │
                        │ • 研发本人 CLI approve（绑定哈希） │
                        │ • 或人工打 hitl:approved-fix 标签 │
                        │   且非 bot、时间晚于卡生成时间     │
                        └────────────────┬────────────────┘
                                         ▼ （未通过零副作用拦截）
                    ┌──────────────────────────────────────┐
                    │ git worktree 隔离沙箱（主工作区之外）  │
                    │ ① 先写复现测试 → 硬断言未修复代码失败  │
                    │ ② 生成最小补丁（禁止改测试/保护目录）  │
                    │ ③ 复现转绿 + 关联测试 + lint/qa:all   │
                    │ 失败 → 回传摘要迭代，超重试自动熔断   │
                    └────────────────┬─────────────────────┘
                                     ▼
              熔断 → 清理 worktree/分支 + 诊断报告 + 通知人工
              全绿 → Gate 2（PR Merge Gate）：
                    • 默认：仅导出本地 `.patch` 与 PR 描述草稿（不推远端、不开 PR）
                    • 显式双开关开启：仅推 `fix/ai-defect-*` 分支并 `POST /pulls` 创建待 Review PR
                    • **任何模式下都绝不自动合并 PR**（由人类在 GitHub 手动合并）
```

## 2. 模块一览

| 文件 | 职责 |
|---|---|
| `state-store.mjs` | 原子 JSON 状态持久化（tmp + rename）、TTL/容量有界幂等去重、需求池幂等 upsert、路径穿越防护 |
| `webhook.mjs` / `adapters.mjs` | `node:http` Webhook 服务、HMAC-SHA256 `timingSafeEqual` 验签（密钥缺失 fail-closed）、body 字节上限、GitHub/飞书/企微/通用 JSON 适配 |
| `repo-index.mjs` | 只读扫描仓内路由、服务、视图组件与文档生成紧凑索引，并提供真实存在路径过滤（防幻觉引用） |
| `triage.mjs` / `ai-client.mjs` | AI 三路分诊（无 AI 配置或 AI 超时/异常时自动回退可解释启发式），输出全部经真实文件过滤 |
| `protected-paths.mjs` | 高危目录/文件写保护、test/fix 阶段文件类型隔离、防符号链接逃逸 |
| `hitl-gates.mjs` | Gate 1 根因哈希绑定审批校验（拒绝 bot、拒绝早于卡生成的标签、卡片篡改哈希完整性自检）与 Gate 2 准入 |
| `sandbox.mjs` | `git worktree` 隔离、先红后绿硬断言、真实 git 变更审计、超重试熔断、Gate 2 本地 patch 或受限 PR |
| `llm-generators.mjs` | 默认 LLM 测试/补丁生成器（测试可完全注入替身） |
| `github-bridge.mjs` | GitHub REST API 桥接（卡片评论存取、timeline 真实打标审计、`POST /pulls` 开 PR；代码层禁止 `/merge` 路径） |
| `cli.mjs` | 统一 CLI 入口 |

## 3. 本地命令行用法

所有命令均在仓库根目录执行：

```bash
# 1. 对一个工单做三路分诊（未配置 AI 时自动走确定性启发式分诊）
node tools/defect-triage/cli.mjs triage \
  --ticket-id ticket-1001 \
  --title "采购单详情页保存报错 500" \
  --body "点击保存后接口报 500，无法保存备注" \
  --labels "bug"

# 2. 查看工单分诊结果与状态（suspected_bug 此时处于 awaiting_gate1_approval，绝不会自动改代码）
node tools/defect-triage/cli.mjs status --ticket-id ticket-1001

# 3. 卡点一：研发本人确认根因卡无误后显式审批（--by 必须是具体人类名，bot 名字会被拒绝）
node tools/defect-triage/cli.mjs approve --ticket-id ticket-1001 --by "zhangsan"

# 4. 在隔离 worktree 中执行先红后绿 TDD 修复（默认只生成本地 patch 与 PR 草稿，不推远端！）
#    若根因卡在审批后被改动导致哈希变化，上一步审批自动失效，需重新 approve
node tools/defect-triage/cli.mjs fix --ticket-id ticket-1001

# 5. 启动本地 Webhook 服务（必须配置密钥，否则拒绝启动）
export DEFECT_TRIAGE_WEBHOOK_SECRET="your-random-webhook-secret"
node tools/defect-triage/cli.mjs serve --port 8789 --host 127.0.0.1
```

### Webhook curl 测试示例

```bash
BODY='{"ticketId":"demo-1","title":"订单导出报错","text":"导出订单时报错 500","labels":["bug"]}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$DEFECT_TRIAGE_WEBHOOK_SECRET" -r | awk '{print $1}')"
curl -s -X POST http://127.0.0.1:8789/webhook/defect \
  -H "Content-Type: application/json" \
  -H "x-defect-signature: $SIG" \
  -d "$BODY"
```

支持的签名头：`x-hub-signature-256`（GitHub `sha256=<hex>`）、`x-defect-signature`、`x-signature-256`、`x-lark-signature`。请求体默认上限 `256 KiB`，超长按 `413` 拒绝；同一 `deliveryId` 或同 `ticketId + 请求体哈希` 幂等去重（持久化在状态目录 `dedup.json`，24h TTL）。

## 4. GitHub Actions 配置（`.github/workflows/defect-triage-hitl.yml`）

- **新 Issue 触发（`opened`/`reopened`）**：执行三路分诊。疑似 Bug 会把根因卡写入 Issue 评论（内嵌 base64 标记块供跨 Job 无状态恢复并校验哈希）；操作咨询直接评论引用真实文档的解答；新需求评论归档并打 `enhancement` 标签。
- **卡点一触发（人工打标签 `hitl:approved-fix`）**：
  - Workflow `if` 第一层检查标签名；
  - `github-context` 命令从 GitHub **timeline `labeled` 事件**提取真实打标人 `actor.login` 与打标时间（如果标签后来被移除则返回 null，绝不沿用旧标签）；
  - 沙箱 CLI `fix` 内部再执行第二次 `verifyGate1Approval`（哈希完整性 + 非 bot + 标签时间 ≥ 卡生成时间），形成双层互不信任的硬卡点。
- **卡点二（只开 PR、绝不合并）**：
  - `issues` 标签触发且修复全绿后推送 `fix/ai-defect-*` 分支并调用 `POST /repos/{owner}/{repo}/pulls` 创建 PR；
  - `workflow_dispatch` 手动触发时若未勾选 `allow_remote_pr`，默认仅产出 patch 报告工件供本地下载审阅；勾选后同样需 Issue 上真实存在 `hitl:approved-fix` 标签才能过 Gate 1。
  - **任何路径下都不会调用 `gh pr merge`、`/merge` 接口或 GitHub 自动合并开关。**

### 需要的 GitHub 配置

- 默认 `GITHUB_TOKEN`（工作流内已按最小权限给 `contents: write` 推分支、`pull-requests: write` 开 PR、`issues: write` 发评论）。注意仓库设置需允许 GitHub Actions 创建 Pull Request（Settings → Actions → General → Allow GitHub Actions to create and approve pull requests；本工作流从不 approve PR）。
- 可选 AI 模型环境（不配则分诊走启发式，但沙箱修复的测试/补丁生成需要配置）：
  - Secrets：`DEFECT_TRIAGE_AI_API_KEY`（或复用 `AI_API_KEY`）
  - Variables（或 Secrets）：`DEFECT_TRIAGE_AI_URL`（HTTPS OpenAI 兼容根地址，例如 `https://api.openai.com/v1`，强制过 SSRF 校验）、`DEFECT_TRIAGE_AI_MODEL`

## 5. 安全写保护清单（AI 沙箱硬拦截）

- 目录：`policy/**`、`migrations/**`、`scripts/migrations/**`、`.github/**`、`functions/lib/authz/generated/**`、`scripts/qa/**`
- 文件（任意层级文件名匹配）：`package.json`、`pnpm-lock.yaml`、`package-lock.json`、`pnpm-workspace.yaml`、`wrangler.toml`（含 `wrangler.*.toml`）、`.env` 与 `.env.*`、`vitest.config.*`、`eslint.config.*`、`tsconfig*.json`、`playwright.config.*`
- 其他硬约束：
  - `fix` 阶段禁止写入或修改任何测试文件（防篡改断言作弊）；`test` 阶段只允许写测试文件；
  - 禁止删除任何已跟踪文件；禁止新增 `.skip` / `.only` / `xit` 等跳过或独占测试代码；
  - 每次改动最多 12 个文件、补丁体积上限 200 KiB；
  - 拒绝通过符号链接写出沙箱目录、拒绝绝对路径与 `..` 穿越；worktree `baseDir` / `worktreePath` / 清理目标额外做 `realpath` 校验，绝不指向主仓库；
  - Gate 1 强制根因卡携带有效正时间戳 `createdAt`（缺失/0 一律 `INVALID_ROOT_CAUSE_CARD`），且根因卡哈希计算与 JSON 落盘语义一致（忽略 `undefined` 属性）；
  - `baseRef`、`baseBranch`、`remote` 等参数拒绝 `-` 开头与非法字符，`git push` 显式使用 `--` 分隔选项；GitHub API 桥接禁止 `%` 编码与 `merge`/`merges` 路径段、仅允许 `GET`/`POST`；
  - 每轮修复失败自动恢复干净基线并重新放回最初的固定红灯测试文件。

## 6. 本地运行测试

测试全部放在仓库 `test/__tests__/defect-triage-*.test.js`（已纳入根 Vitest `unit-node` 与 `pnpm lint`），使用临时 `os.tmpdir()` 目录和临时 git 仓运行真实 `git worktree` 与 `node --test` 验证，不触碰主工作区、不访问真实外网：

```bash
node node_modules/vitest/vitest.mjs run test/__tests__/defect-triage-webhook.test.js test/__tests__/defect-triage-triage.test.js test/__tests__/defect-triage-sandbox.test.js test/__tests__/defect-triage-cli-bridge.test.js
```
