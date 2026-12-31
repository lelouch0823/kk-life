# 跨部门 AI 缺陷三路分诊与双卡点 HITL 工作流

本目录是**独立于主业务运行时**（Cloudflare Pages / Workers / Hono 主应用完全不加载本目录）的仓内研发效能工具链，**零第三方 npm 依赖**（纯 Node 内置模块，Node >= 20）。

## 1. 工作流总览与不可绕过的边界

```text
Webhook（HMAC-SHA256 + 大小上限 + 两阶段幂等去重） / GitHub Issue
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
                    │ ④ 门禁后 commit 前二次审计（锚定 SHA） │
                    │ 失败 → 回传摘要迭代，超重试自动熔断   │
                    └────────────────┬─────────────────────┘
                                     ▼
              熔断 → 清理 worktree/分支 + 诊断报告 + 通知人工
              全绿 → Gate 2（PR Merge Gate）：
                    • 默认：仅导出本地 `.patch` 与 PR 描述草稿（不推远端、不开 PR）
                    • 显式双开关开启：仅推 `fix/ai-defect-*` 分支并 `POST /pulls` 创建待 Review PR
                    • **任何模式下都绝不自动合并 PR**（由人类在 GitHub 手动合并）
```

### 1.1 纵深安全加固要点

- **根因卡评论防走私**：`encodeCardComment` 首行固定唯一标记，展示正文所有插值经 `sanitizeBotText` 全角化 `<`/`>` 并清理控制字符；`decodeCardFromCommentBody` fail-closed 要求全文仅 1 个标记、严格位于第一行且其余正文无任何 HTML 注释/marker 字样。咨询回复与需求标题写入 Bot 评论前同样经 `sanitizeBotText`。
- **卡片路径二次校验与权限核验**：`triage` 在 Gate 0 产出根因卡时即用 `!isProtectedPath` 过滤 `candidateFiles`、`suggestedTestFiles` 与 `recommendedFixScope`；`github-context` / `fix` / `serve` 对恢复或加载的根因卡再次复核非保护路径、非 `..`/绝对路径/`-` 参数段、无 realpath 逃逸且候选文件真实存在；GitHub 打标审批人要求 `sender.type === 'User'` 并经 `/collaborators/{user}/permission` 实时核验仓库 `write`/`maintain`/`admin` 权限，read/triage/Bot/非 2xx 一律拒绝。分页拉满仍满页时抛错防止截断误判。
- **保护路径与 patch 状态机终检**：保护规则大小写不敏感（含 `.npmrc`、`pnpmfile.cjs`、`CLAUDE.md`、`prettier.config.*`、`.gitignore`、`playwright.*.config.*`、`tools/defect-triage/`、`functions/lib/authz/`、`.augment/`、`.defect-triage/` 及无尾斜杠保护目录名本身如 `policy`/`scripts`/`.github`/`tools`/`migrations`），拒绝任何以 `-` 开头的路径段；测试文件参数用 `./` 前缀（实测 vitest 3 中 `--` 会使位置过滤失效）；`validateExportedPatch` 采用 header/hunk 状态机解析（不误杀 hunk 正文文本），header 区仅白名单放行 `100644`/`100755` 文件模式，拒绝 `0120000`/`120000`/`160000`、`deleted file mode`、`+++ /dev/null`、`rename`/`copy`、`GIT binary patch`、header 区 `Subproject commit`、传统无 `diff --git` 头 unified diff 及 `---`/`+++` 路径失配；UTF-8 多字节八进制转义路径通过 `Buffer.from(bytes)` 正确解码。
- **双 Job VM 级隔离与零 AI 代码发布**：GitHub Actions 将审批修复拆为 2 个独立 Job：
  1. `approved_fix_sandbox`（低权限 VM，仅 `contents: read` / `issues: read`）：核验 Gate 1 与审批人权限 → 记录 `base_sha` → 在无 `GITHUB_TOKEN` 的步骤执行本地 worktree 沙箱 TDD → 仅上传最小化 handoff 工件（`fix.patch` + `fix-handoff.json`）；
  2. `approved_fix_publish_pr`（全新干净 VM，持有 `contents: write` / `pull-requests: write` / `issues: write`）：checkout 指定 `base_sha`、下载工件到 `/tmp/hitl-artifact`、**绝不执行任何 AI 生成代码或 npm/pnpm 脚本**，仅用原版仓内脚本二次校验 patch、应用后通过 `git -c core.quotePath=false diff --cached --raw -z` 严格断言仅有 `A`/`M` 且模式仅限 `100644`/`100755`、用限定作用域的 `credential.https://github.com.helper`（仅 `get` 动作吐出 token）推送并开待 Review PR。第三方 Action 全部固定真实 40 位 commit SHA。
- **其余纵深项**：`safeTicketId` 对被清洗字符改变原值或超 80 字符的 ID 追加原始字符串 sha256 前 16 位防碰撞；自定义 Webhook 携带 `x-defect-timestamp`（±5 分钟）时强制将时间戳纳入 HMAC（`${timestamp}.${rawBody}`）防改头重放；AI 端点拒绝 CGNAT/site-local/benchmark 等私网段，响应采用 `res.body.getReader()` 流式读取实时限流 `4MB`（超限或超时立即 `reader.cancel()`）；主仓指纹校验同时覆盖 `HEAD`、`status`、`diff`、`.git/config` 与 `.git/info/exclude`；Issue 标题/正文/标签在进入模型 prompt 前限长。

## 2. 模块一览

| 文件 | 职责 |
|---|---|
| `state-store.mjs` | 原子 JSON 状态持久化（tmp + rename）、跨进程文件锁保护的去重表与需求池、两阶段 `beginDedup`/`commitDedup`/`abortDedup`、工单状态常量校验、路径穿越防护 |
| `ticket-status.mjs` | `TICKET_STATUS` 冻结常量与 `assertValidTicketStatus` 状态白名单校验 |
| `ticket-id.mjs` | `buildGithubTicketId(repoFullName, issueNumber)` 统一 GitHub 工单 ID 规则（adapters / bridge / cli 共用） |
| `async-utils.mjs` | `withAbortTimeout` 统一超时 + AbortSignal 竞态包装，timer 在 `finally` 清理 |
| `sandbox-env.mjs` | `buildSandboxChildEnv` 子进程环境白名单与 git hooks 禁用配置 |
| `webhook.mjs` / `adapters.mjs` | `node:http` Webhook 服务、HMAC-SHA256 `timingSafeEqual` 验签（密钥缺失 fail-closed）、body 字节上限、超时信号取消与失败可重投去重、GitHub/飞书/企微/通用 JSON 适配 |
| `repo-index.mjs` | 只读扫描仓内路由、服务、视图组件与文档生成紧凑索引，并提供真实存在路径过滤（防幻觉引用） |
| `triage.mjs` / `ai-client.mjs` | AI 三路分诊（无 AI 配置或 AI 超时/异常时自动回退可解释启发式）、同内容根因卡复用不作废审批、SSRF 端点校验、单次请求超时预算覆盖 |
| `protected-paths.mjs` | 高危目录/文件写保护、test/fix 阶段文件类型隔离、防符号链接逃逸 |
| `hitl-gates.mjs` | Gate 1 根因哈希绑定审批校验（拒绝 bot、拒绝早于卡生成的标签、卡片篡改哈希完整性自检）与 Gate 2 准入 |
| `sandbox.mjs` | `git worktree` 隔离、先红后绿硬断言（拒绝 126/127/超时）、`baseSha` 锚定前后双重写保护审计、导出 patch 终检、超重试熔断、AbortSignal 取消、Gate 2 本地 patch 或受限 PR |
| `llm-generators.mjs` | 默认 LLM 测试/补丁生成器（统一 JSON 提取与 60s 超时预算传递，测试可注入替身） |
| `github-bridge.mjs` | GitHub REST API 桥接（受信 bot + 未编辑 + 工单匹配根因卡分页恢复、timeline 分页真实打标审计、`POST /pulls` 开 PR；代码层禁止合并路径） |
| `cli.mjs` | 统一 CLI 入口（错误路径同样向 stdout 输出合法 JSON） |

## 3. 本地命令行用法与环境变量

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
#    若根因卡在审批后被改动导致哈希变化，上一步审批自动失效，需重新 approve；
#    若根因卡业务内容未变，重跑 triage 会复用原卡，不会作废已有审批。
#    未过 Gate 1 优先返回退出码 2 且 stdout 为合法 JSON；过 Gate 1 但缺 AI 配置返回退出码 4（config_error）。
node tools/defect-triage/cli.mjs fix --ticket-id ticket-1001

# 5. 启动本地 Webhook 服务（必须配置密钥，否则拒绝启动）
export DEFECT_TRIAGE_WEBHOOK_SECRET="your-random-webhook-secret"
node tools/defect-triage/cli.mjs serve --port 8789 --host 127.0.0.1

# 仅在受信内网开启：收到人类打的 hitl:approved-fix 标签后自动进入沙箱修复（默认 false）
node tools/defect-triage/cli.mjs serve --port 8789 --auto-fix-on-label true
```

### 环境变量与参数

| 名称 | 默认值 | 说明 |
|---|---|---|
| `DEFECT_TRIAGE_WEBHOOK_SECRET` | 无（必填） | Webhook HMAC-SHA256 密钥 |
| `DEFECT_TRIAGE_AI_API_KEY` / `AI_API_KEY` | 空 | AI 客户端密钥（沙箱内测试/门禁子进程不会继承） |
| `DEFECT_TRIAGE_AI_URL` / `AI_API_URL`、`DEFECT_TRIAGE_AI_MODEL` / `AI_MODEL` | 空 | OpenAI 兼容 HTTPS 根地址与模型名（SSRF 私网/CGNAT/NAT64/内嵌 IPv4 拦截） |
| `DEFECT_TRIAGE_AI_TIMEOUT_MS` | `60000` | AI HTTP 单次请求超时预算（默认与 `llm-generators` 的 60s 对齐；生成器调用也会显式把自身 `timeoutMs` 传入客户端合并） |
| `--auto-fix-on-label`（`serve`） | `false` | 收到 `hitl:approved-fix` 标签时：无论是否开启，只要卡片通过 `verifyGate1Approval` 就把工单更新为 `approved_for_fix`（仅记录状态）；为 `true` 时才真正触发沙箱修复。Webhook 回调超时（默认 30s）会通过 `ctx.signal` 取消沙箱并中止去重键以便重投 |
| `DEFECT_TRIAGE_BOT_LOGIN` | `github-actions[bot]` | GitHub 根因卡恢复信任的评论作者 login |
| `DEFECT_TRIAGE_ENABLE_REMOTE_PR` | 未设置 | Gate 2 远端推送环境开关（需与 `--allow-remote-pr` 同时为开） |

支持的签名头：`x-hub-signature-256`（GitHub `sha256=<hex>`）、`x-defect-signature`、`x-signature-256`、`x-lark-signature`。请求体默认上限 `256 KiB`，超长按 `413` 拒绝。幂等键**只由签名保护的内容**派生（`ticketId` + `label` + `sha256(rawBody)`），不混入未签名的 `deliveryId`/`x-request-id` 头，防攻击者改头重放。`beginDedup` 先占在途位，handler 成功后才 `commitDedup` 持久化，失败/超时 `abortDedup` 释放，允许发送方重投。`dedup.json` 持久化去重与需求池读-改-写均由跨进程文件锁保护。

## 4. GitHub Actions 配置（`.github/workflows/defect-triage-hitl.yml`）

- **新 Issue 触发（`opened`/`reopened`）**：执行三路分诊。疑似 Bug 会把根因卡写入 Issue 评论（由 `github-actions[bot]` 发布，内嵌 base64 标记块供跨 Job 恢复并校验哈希）；操作咨询评论引用真实文档的解答；新需求评论归档并打 `enhancement` 标签。
- **卡点一触发（人工打标签 `hitl:approved-fix`）**：
  - Workflow `if` 第一层检查标签名；checkout 均设置 `persist-credentials: false`；
  - `github-context` **先**从 timeline 分页（最多 10 页）提取真实打标人 `actor.login` 与 `labelAppliedAt`（若标签后来被移除则 `labelAppliedAt` 为 null），**再**分页拉取 Issue 评论恢复根因卡；
  - 根因卡评论必须同时满足：作者 login 在受信 bot 列表（默认仅 `github-actions[bot]`）、`created_at` 为有效正时间且未被编辑（`updated_at` 与 `created_at` 一致）、发布时间 `<= labelAppliedAt`（晚于维护者打标时间的评论卡拒绝）、卡内哈希自洽且 `createdAt > 0`、`card.ticketId` 严格等于当前 `owner/repo + issueNumber` 推导出的工单 ID；
  - 沙箱 CLI `fix` 内部再执行第二次 `verifyGate1Approval`（哈希完整性 + `createdAt` 正时间戳 + 非 bot + 标签时间 ≥ 卡生成时间），形成双层互不信任的硬卡点。
- **卡点二（只开 PR、绝不合并）**：
  - `issues` 标签触发且修复全绿后推送 `fix/ai-defect-*` 分支并调用 `POST /repos/{owner}/{repo}/pulls` 创建 PR；
  - `workflow_dispatch` 手动触发时若未勾选 `allow_remote_pr`，默认仅产出 patch 报告工件供本地下载审阅；勾选后同样需 Issue 上真实存在 `hitl:approved-fix` 标签才能过 Gate 1。
  - **任何路径下都不会调用合并 PR 命令、合并接口或 GitHub 自动合并开关。** 工作流解析结果 JSON 做了容错与字段控制字符过滤，CLI 输出异常也会发 Issue 结果说明并按真实退出码失败。

### 需要的 GitHub 配置

- 默认 `GITHUB_TOKEN`（工作流内已按最小权限给 `contents: write` 推分支、`pull-requests: write` 开 PR、`issues: write` 发评论）。注意仓库设置需允许 GitHub Actions 创建 Pull Request（Settings → Actions → General → Allow GitHub Actions to create and approve pull requests；本工作流从不 approve PR）。
- 可选 AI 模型环境（不配则分诊走启发式，但沙箱修复的测试/补丁生成需要配置）：
  - Secrets：`DEFECT_TRIAGE_AI_API_KEY`（或复用 `AI_API_KEY`）
  - Variables（或 Secrets）：`DEFECT_TRIAGE_AI_URL`（HTTPS OpenAI 兼容根地址，例如 `https://api.openai.com/v1`，强制过 SSRF 校验）、`DEFECT_TRIAGE_AI_MODEL`

## 5. 安全模型、威胁边界与写保护清单

### 安全模型与威胁边界（必读）

- **`git worktree` 是文件组织隔离，不是 OS 级安全沙箱。** 沙箱子进程虽然默认使用严格白名单环境（剥离所有 `TOKEN`/`SECRET`/`KEY`/`PASSWORD`/`CREDENTIAL`/`AUTH` 与 `NODE_OPTIONS`）、禁用 git hooks（环境级 `core.hooksPath` 与 commit/push 命令级 `-c` 双保险）、锚定 `baseSha` 做测试前/测试后双重审计与 patch 终检、退出后清理同进程组残留孙进程，但被 AI 生成且未审查的测试代码理论上仍能访问宿主机文件系统路径。因此**必须在可信人工完成 Gate 1 审批后才运行修复**；在生产公网仓库推荐外层再加容器隔离与受限网络（如独立无凭证 runner 容器、出站域名白名单）。
- 远端推送认证只在双开关通过、即将执行 `git push` 的单条 git 命令中通过隔离环境（`GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_TERMINAL_PROMPT=0`）与限定作用域 `credential.https://github.com.helper`（仅在 `test "$1" = get` 时从单次进程 env 读取，不回退 `process.env`、不进 argv、不写 remote URL、不打印到日志/报告）瞬时提供，checkout 关闭 `persist-credentials`。
- 红灯硬边界：未修复代码上复现测试退出码为 `0` 属假红灯（计入重试、不给凭证）；退出码 `126`/`127` 或超时属测试运行环境异常，直接返回 `config_error`（`TEST_ENVIRONMENT_INVALID`），不再调用修复 LLM 白烧预算。支持传入 `AbortSignal` 提前取消（`outcome: 'cancelled'`）。

### 保护路径清单（AI 沙箱硬拦截）

- 目录：`policy/**`、`migrations/**`、`scripts/**`（整个 scripts 目录，含 QA、迁移与所有运维脚本）、`.github/**`、`functions/lib/authz/generated/**`、`test/setup/**`、`test/helpers/**`
- 文件（任意层级文件名匹配）：`package.json`、`pnpm-lock.yaml`、`package-lock.json`、`pnpm-workspace.yaml`、`wrangler.toml`（含 `wrangler.*.toml`）、`.env` 与 `.env.*`、`vitest.config.*`、`eslint.config.*`、`vite.config.*`、`playwright.config.*`（支持 `.js/.cjs/.mjs/.ts/.cts/.mts` 变体）、`tsconfig*.json`
- 其他硬约束：
  - 测试文件仅指匹配 `*.{test,spec}.{js,cjs,mjs,jsx,ts,tsx}` 的文件（普通共享 `.js` 即使位于 `test/` 或 `__tests__/` 下也不算可写测试文件）；
  - `fix` 阶段禁止写入或修改任何测试文件（防篡改断言作弊）；`test` 阶段只允许写测试文件；
  - 禁止删除任何已跟踪文件；禁止新增 `.skip` / `.only` / `xit` 等跳过或独占测试代码；禁止在沙箱内擅自产生 HEAD commit（`UNAUTHORIZED_HEAD_COMMIT`）；
  - 每次改动最多 12 个文件、补丁体积上限 200 KiB；门禁通过后、`git add` 前再次核对审计与文件快照哈希集合未变，导出 patch 后再做一次保护路径/删除文件/空补丁断言；
  - 拒绝通过符号链接写出沙箱目录、拒绝绝对路径与 `..` 穿越；worktree `baseDir` / `worktreePath` / 清理目标额外做 `realpath` 校验，绝不指向主仓库；
  - `baseRef`、`baseBranch`、`remote` 等参数拒绝 `-` 开头与非法字符，`baseSha` 仅允许合法十六进制提交哈希，分支参数进入 `git push` 前使用 `--` 分隔；GitHub API 桥接禁止 `%` 编码与合并端点路径段、仅允许 `GET`/`POST`；
  - 每轮修复失败自动恢复至原始 `baseSha` 干净基线并重新放回最初的固定红灯测试文件。

## 6. 本地运行测试

测试全部放在仓库 `test/__tests__/defect-triage-*.test.js`（已纳入根 Vitest `unit-node` 与 ESLint），使用临时 `os.tmpdir()` 目录和临时 git 仓运行真实 `git worktree` 与 `node --test` 验证，不触碰主工作区、不访问真实外网：

```bash
node node_modules/vitest/vitest.mjs run test/__tests__/defect-triage-webhook.test.js test/__tests__/defect-triage-triage.test.js test/__tests__/defect-triage-sandbox.test.js test/__tests__/defect-triage-cli-bridge.test.js
pnpm exec eslint tools/defect-triage test/__tests__/defect-triage-*.test.js
```
