# 子任务 3：跨部门 AI 缺陷三路分诊与双卡点 HITL 工作流（defect-triage-hitl-workflow）

> 父任务：`12-31-supply-chain-ai-highlights`。子任务 1 和子任务 2 已验绿并**已完成本地 git 提交**（工作区干净、未 push）。本子任务独立落在 `tools/defect-triage/` + `.github/workflows/defect-triage-hitl.yml` + 测试（`test/__tests__/defect-triage-*.test.js`），**零侵入主业务运行时、不改 `package.json`/`pnpm-lock.yaml`、`functions/`、`src/`、`migrations/`、`policy/`、`wrangler.toml`**。

## 1. 已核实的工程约束

- 根 `package.json` 为 `"type": "module"`：`tools/defect-triage/` 下统一使用显式 `.mjs`（纯 Node ESM，仅用 Node 内置模块 `node:http` / `node:crypto` / `node:fs` / `node:path` / `node:os` / `node:child_process` / `node:url` / `node:util`，**零新增 npm 依赖**）。
- `vitest.config.js` 的 `unit-node` 已包含 `'test/**/__tests__/*.{test,spec}.{js,mjs}'`，且 `pnpm lint` 已覆盖 `test` 目录。因此所有测试放在 `test/__tests__/defect-triage-*.test.js`（普通 `.js` ESM），自动进入 `pnpm test:unit:run` 与 `pnpm lint`。
- `pnpm lint` 默认扫描 `src shared functions scripts test`（不含 `tools/`），但 `tools/defect-triage/*.mjs` 代码仍须保持无 `no-undef`、无未使用变量、无 shell 注入的干净风格。
- CI 工作流 `.github/workflows/ci-test.yml` 基线：`ubuntu-latest`、`actions/checkout@v4`、`pnpm/action-setup@v4`、`actions/setup-node@v4`（`node-version: '22'`、`cache: 'pnpm'`）、OPA `v1.23.2`（固定 SHA256 `287fd4055e516c612d6beaf04d29413cdea2c3bcbac57d8e0b385f83ec025c5b`）。
- 本地状态目录默认为 `<repoRoot>/.defect-triage/`（追加到 `.gitignore`，不入库）；沙箱 `git worktree` 默认放在系统临时目录 `os.tmpdir()/kk-defect-triage-worktrees/` 下（`fs.mkdtempSync` 随机唯一目录），**绝不放在主工作区内、绝不触碰主工作区文件**。

## 2. 模块清单与冻结签名（全部在 `tools/defect-triage/`）

1. `state-store.mjs`（原子状态与幂等去重存储）
   - `export class StateStore { constructor({ stateDir }) ... }`
   - 内部文件布局（全部 JSON，写入走 `tmp` 临时文件 + `fs.renameSync` 原子替换，绝不半写损坏）：
     - `tickets/<safeTicketId>.json`（工单归一化记录与状态：`status` ∈ `'received'|'replied'|'feature_pooled'|'awaiting_gate1_approval'|'approved_for_fix'|'fixing'|'circuit_breaker_fused'|'ready_for_manual_pr'|'awaiting_human_pr_merge'`）
     - `cards/<safeTicketId>.json`（根因卡）
     - `approvals/<safeTicketId>.json`（人工审批记录）
     - `feature-pool.json`（需求池数组，按 `ticketId` 幂等 upsert，不重复堆积）
     - `dedup.json`（`{ entries: { [dedupKey]: timestampMs } }`，带 TTL 默认 24h 与最大条数 5000 的有界淘汰，杜绝无界增长）
     - `reports/<safeTicketId>-<timestamp>-<kind>.json`（运行/熔断/PR 报告）与导出的 `.patch` / `.body.md`
   - `safeTicketId`：仅保留 `[A-Za-z0-9_-]` 并将其他字符替换为 `-`（最长 80 字符），空则回退 `'ticket'`，所有文件路径必须经 `path.resolve` 确认落在 `stateDir` 内。
   - 方法：`saveTicket`, `getTicket`, `updateTicketStatus`, `saveCard`, `getCard`, `saveApproval`, `getApproval`, `upsertFeaturePoolItem(item)`（返回 `{ item, deduplicated }`）, `isDuplicate(key, nowMs)`（若 key 未出现或已过期返回 false 并记录当前时间，否则 true；读取损坏 JSON 视为空集自愈）, `saveReport(ticketId, kind, data)`（返回落盘文件绝对路径）。
   - `hashObjectSha256(obj)`：基于稳定键排序 JSON 的 SHA-256 hex。

2. `adapters.mjs`（Webhook 载荷归一化适配）
   - `export function adaptWebhookPayload({ headers = {}, payload = {}, deliveryId = null, nowMs = Date.now() } = {})`
   - 返回判别联合 `{ kind, ... }`：
     - GitHub Issues（检测 `payload.issue` 与 `payload.action`）：
       - `action === 'opened'`（或其他非 labeled 需要归集时）→ `{ kind: 'ticket', source: 'github', ticket: { ticketId: 'gh-<repo>-<number>', number, title, body, labels: string[], source: 'github', author: sender.login, createdAt: nowMs } }`（`ticketId` 只含安全字符：repo 名 `/` 替换为 `-`）。`action === 'reopened'` 也作为 `ticket` 归集。
       - `action === 'labeled'`：返回 `{ kind: 'label_event', label, isApprovalLabel: label === 'hitl:approved-fix', actor: payload.sender?.login, labels: string[], ticket: {...} }`（上层决定走 Gate 1 审批后触发或忽略）。
     - 飞书（`payload.header?.event_type` 或 `payload.type === 'url_verification'` 或 `payload.schema === '2.0'`）：
       - `type === 'url_verification'` → `{ kind: 'challenge', challenge: String(payload.challenge || '') }`（**注意：仅在 HMAC 验签通过后才返回此响应**，未验签请求在 Webhook 层已被 401 拦截）。
       - 普通消息：从 `payload.event?.message?.message_id` / `content`（`content` 为 JSON 字符串时解析 `.text`）或 `payload.text` 提取文本，`ticketId: 'fs-' + (message_id || header.event_id || hash)`。
     - 企业微信（`payload.msgtype` 或 `payload.from?.userid` 或 `payload.weixin`）：从 `payload.text?.content || payload.content || payload.message` 提取，`ticketId: 'wecom-' + (msgid || webhook_msg_id || hash)`。
     - 通用 JSON：`id = payload.ticketId || payload.id || deliveryId`，`text = payload.text || payload.body || payload.description || payload.message || ''`，`title = payload.title || text.slice(0, 60)`，`labels` 归一字符串数组（支持 `['bug']` 或 `[{name:'bug'}]`），`ticketId = String(id).trim()`（必须非空，否则 `{ kind: 'invalid', reasonCode: 'MISSING_TICKET_ID' }`）。
     - 识别不了的空对象 → `{ kind: 'ignored', reasonCode: 'UNSUPPORTED_PAYLOAD' }`。

3. `webhook.mjs`（HMAC 验签 + 限长 + 幂等 Node HTTP 服务）
   - `export function computeHmacSha256(rawBodyBufferOrString, secret)` → hex 字符串。
   - `export function verifyWebhookSignature({ rawBody, headers = {}, secret })`：
     - `!secret` → false（未配置密钥 fail-closed 拒绝一切请求！）。
     - 依次支持请求头：`x-hub-signature-256`（`sha256=<hex>`，GitHub 标准）、`x-defect-signature`、`x-signature-256`（兼容带 `sha256=` 前缀或纯 hex）。也支持 Feishu 风格的 `x-lark-signature`（同样用配置密钥对 `rawBody` 做 HMAC-SHA256 比对，`tools/` 文档明确说明自定义机器人/代理转发时以 raw body 签名头传入）。
     - 用 `crypto.createHmac('sha256', secret).update(rawBody).digest()` 与解析出的 Buffer 做 `crypto.timingSafeEqual`（长度不一致先判 false，不抛异常；拒绝非 64 位合法 hex 或长度不等于 32 字节的签名）。
   - `export function createDefectWebhookServer(options)`：
     - 参数：`{ secret, host = '127.0.0.1', port = 8789, maxBodyBytes = 256 * 1024, stateStore, path = '/webhook/defect', onTicket = null, onLabelEvent = null, challengeHandler = null, logger = console }`（`secret` 为空时构造函数直接 `throw new Error(...)` fail-closed；`stateStore` 可传实例或 `{ stateDir }` 配置，内部兜底创建；`onTicket` / `onLabelEvent` 可注入异步回调处理分诊/自动审批动作）。
     - 默认仅监听 `127.0.0.1`（回环地址；如需公网暴露由用户显式配 `host = '0.0.0.0'` 或放在带鉴权反向代理后，文档说明）。
     - 请求处理规则：
       - 非 POST → `405` JSON `{ ok: false, error: 'method_not_allowed' }`（并设 `Allow: POST`）。
       - 路径不匹配 `options.path`（支持 `OPTIONS` CORS 预检返回 204 空响应）→ `404`。
       - `Content-Length` 超 `maxBodyBytes` 直接 `413`（不读完请求体）；分块读取累计字节一旦超 `maxBodyBytes` 立即停止读取并销毁/排空 socket 后返回 `413`（只响应一次，防双重写响应头崩溃——用 `responded` 守卫或 `req.destroy()` 前先 `res.end` 的稳妥顺序处理）。
       - 先做 HMAC 验签（在 JSON.parse **之前**对原始字节验签！）→ 失败 `401` `{ ok: false, error: 'invalid_signature' }`。
       - JSON 解析失败 → `400` `{ ok: false, error: 'invalid_json' }`。
       - `adaptWebhookPayload` 分发：
         - `kind === 'challenge'` → `200 { challenge }`。
         - `kind === 'ignored' | 'invalid'` → 对应 `200 { ok: true, ignored: true, reasonCode }` 或 `400`。
         - `kind === 'label_event'`：计算幂等键 `label:${ticketId}:${label}:${deliveryId || bodyHash}`；已重复 → `200 { ok: true, duplicate: true }`；否则写幂等记录并调用 `await onLabelEvent?.(eventInfo)`（默认未注入时记录 label 事件到 stateStore 并返回 `202 { ok: true, queued: false, kind: 'label_event', isApprovalLabel }`；注入回调时回调异常被捕获返回 `500` 并记安全日志，不泄露内部栈给客户端？对内部 Webhook 工具返回安全错误文案 `'handler_failed'` 即可，详细错误只写 `logger.error` 脱敏摘要）。
         - `kind === 'ticket'`：幂等键 `ticket:${ticketId}:${deliveryId || bodySha256}` → 重复返回 `200 { ok: true, duplicate: true, ticketId }`（**不会重复调用 `onTicket`**）；新工单先 `stateStore.saveTicket` 落库（`status: 'received'`）并记录幂等，调用 `onTicket?.(ticket, { stateStore })`：默认若无 `onTicket` 则仅落库返回 `202 { ok: true, received: true, ticketId }`；有 `onTicket` 时 `await` 回调（默认超时保护如 30s 防长任务挂死 HTTP 连接——回调超时/异常返回 `500 { ok: false, error: 'handler_failed' }`），成功返回 `200`（或 `202`）JSON `{ ok: true, ticketId, duplicate: false, result: <回调安全返回值> }`。
     - 返回的 `server` 原生 `http.Server` 实例附 `.closeAsync()` 辅助方法或标准 `server.close(cb)` 均可（测试用标准 `server.listen(0, '127.0.0.1')` 动态端口，绝不占用固定端口）。

4. `repo-index.mjs`（只读仓库静态索引）
   - `export function buildRepositoryIndex(repoRoot, options = {})`：
     - 同步只读扫描（`fs.readdirSync({ withFileTypes: true })`），忽略 `node_modules`、`.git`、`.wrangler`、`.defect-triage`、`dist`、`minisales/miniprogram_npm`、`coverage`；符号链接目录不跟随（防目录逃逸）。
     - 扫描四个维度，全部硬上限（默认 `routes <= 300`、`services <= 200`、`views <= 300`、`docs <= 200`）：
       - `routes`：扫描 `functions/lib/hono/routes/**/*.js` 中的 `app.(get|post|put|patch|delete)('<path>'` 正则提取路径与方法及所属文件相对路径（`/` 分隔、相对 `repoRoot`）；
       - `services`：扫描 `functions/services/**/*.js`（排除 `__tests__`）提取 `export class <Name>` 或文件 basename 及文件路径；
       - `views`：扫描 `src/views/**/*.vue` 与 `src/components/**/*.vue`（排除 `__tests__`）记录组件名与文件路径；
       - `docs`：扫描 `docs/**/*.md` 与根目录 `README.md`、`AGENTS.md` 记录 `path` 与首个 `# ` 标题（无标题用文件名）。
     - 返回 `{ generatedAt, counts, routes, services, views, docs }`（纯 JSON 可序列化，无函数与绝对根路径外泄）。
   - `export function formatIndexForPrompt(index, maxChars = 12000)` → 紧凑文本供 LLM 上下文。
   - `export function filterExistingPaths(paths = [], repoRoot)` → 仅保留字符串、非绝对、无 `..` 且 `fs.existsSync(path.resolve(repoRoot, p))` 且 `realpath` 包含在 `realpath(repoRoot)` 内的相对路径（`/` 分隔），去重、上限 20 条（防幻觉引用不存在文件）。

5. `triage.mjs`（AI 三路分诊 + 离线确定性兜底）
   - `export const TRIAGE_LANES = ['usage_inquiry', 'feature_request', 'suspected_bug']`。
   - `export function heuristicClassify(ticket, repoIndex)` → 离线确定性分类结果：
     - 归一化文本 `title + ' ' + body` 与 `labels`：
     - Bug 信号词（`报错`、`异常`、`崩溃`、`白屏`、`打不开`、`不生效`、`失败`、`错误`、`无法提交`、`无法保存`、`bug`、`error`、`500`、`crash`、`broken`、`fail` 等）→ `suspected_bug`（`riskLevel` 涉库存/订单/金额/权限/成本词 → `'high'`，常规功能 → `'medium'`）；
     - 需求信号词（`建议新增`、`希望支持`、`能不能增加`、`新需求`、`加个功能`、`feature request`、`enhancement`、`please add`、`support` 且非报错）或标签含 `enhancement`/`feature` → `feature_request`（bug 信号优先于普通 `'支持'` 模糊词，避免「不支持导出报错」误判为新需求——只有明确无报错信号时才归 `feature_request`）；
     - 其余（含 `如何`、`怎么`、`怎么用`、`where`、`how to`、操作咨询类）→ `usage_inquiry`。
     - 根据关键词与 `repoIndex` 的路由/服务/视图/文档标题做简单子串重叠打分，挑出相关 `candidateFiles`（上限 5）与 `relatedDocs`（上限 5，仅来自真实 `index.docs` 路径）。
   - `export async function triageTicket({ ticket, repoRoot, stateStore, repoIndex = null, aiClient = null, nowMs = Date.now() })`：
     - `repoIndex = repoIndex || buildRepositoryIndex(repoRoot)`；若 `aiClient`（函数 `(messages, { signal }) => Promise<string>` 返回模型文本内容）非空：构建三路分诊 prompt（要求返回 JSON `{ lane, summary, reply?, docPaths?, featureSpec?, rootCauseCard? }`），用硬超时 `AbortController`（默认 15s）调用，捕获全部异常/超时 → 回退 `heuristicClassify` 并标 `usedFallback: true`；LLM 成功解析 JSON 且 `lane` 合法时采用其结构化结果并标 `usedFallback: false`（JSON 提取容错去 ```json 围栏）。`aiClient` 为空直接用启发式（`usedFallback: true`）。
     - **输出代码级引用校验（防幻觉）**：无论 AI 还是启发式，最终 `docPaths` 与 `candidateFiles` 都过 `filterExistingPaths` 或存在于 `repoIndex.docs`（确保是仓内真实文件），过滤掉的路径计数写入 `droppedUnverifiedPaths`。
     - 三路动作：
       - `usage_inquiry`：`status = 'replied'`，`reply` 为咨询解答文本（含引用文档列表），保存工单记录，`return { lane: 'usage_inquiry', ticketId, status, reply, docPaths, usedFallback, droppedUnverifiedPaths }`。
       - `feature_request`：`featureSpec` 归一为 `{ title, summary, acceptanceCriteria: string[], labels: [...['enhancement'] 去重] }`，调用 `stateStore.upsertFeaturePoolItem` 归档到需求池（同一 `ticketId` 重跑幂等更新不重复入库，返回 `deduplicated` 标志），`status = 'feature_pooled'`，返回 `{ lane: 'feature_request', ticketId, status, featureSpec, featurePoolDeduplicated, usedFallback }`。（可选注入 `deps.createEnhancementIssue` 回调时才创建外部 enhancement Issue；默认绝不外发网络请求。）
       - `suspected_bug`：构造**根因卡** `card`：`{ ticketId, title, summary, candidateFiles, callChain: string[], reproductionHypothesis, riskLevel: 'low'|'medium'|'high', riskReasons: string[], suggestedTestFiles: string[], recommendedFixScope: string[], createdAt: nowMs }`（`suggestedTestFiles` 同样仅收真实存在的 `test/` 或 `__tests__` 路径；`callChain` 非空数组兜底）。计算 `rootCauseHash = hashObjectSha256(card)` 并附到卡上 `{ ...card, rootCauseHash }`；`stateStore.saveCard` 落盘，`updateTicketStatus(ticketId, 'awaiting_gate1_approval')`；返回 `{ lane: 'suspected_bug', ticketId, status: 'awaiting_gate1_approval', rootCauseCard: cardWithHash, gate1Approved: false, usedFallback }`——**分诊阶段绝不进入任何代码修改**。

6. `protected-paths.mjs`（高危目录写保护与路径防逃逸）
   - `export const PROTECTED_PATH_PATTERNS`（人类可读说明数组）与 `export const PROTECTED_BASENAMES`（Set）。
   - `export function isProtectedPath(relPath)` → boolean，拦截规则（先归一 `\` 为 `/`、去 `./`）：
     - 空字符串、绝对路径（`/` 开头或 `C:` 盘符）、含 `..` 段、含 `.git` 段、含 NUL → 一律视为危险返回 `true`；
     - 目录前缀：`policy/`、`migrations/`、`scripts/migrations/`、`.github/`、`functions/lib/authz/generated/`、`scripts/qa/`；
     - 文件名（任意层级 basename 匹配均拦截）：`package.json`、`pnpm-lock.yaml`、`package-lock.json`、`pnpm-workspace.yaml`、`wrangler.toml`（及 `wrangler.*.toml`）、`.env` 或 `.env.*`、`vitest.config.js`、`vitest.real-api.config.js`、`eslint.config.js`、`playwright.config.ts`、根 `tsconfig.json` 与 `tsconfig.*.json`。
   - `export function isTestFilePath(relPath)` → boolean：匹配 `/\.(?:test|spec)\.[cm]?[jt]sx?$/` 或路径段含 `__tests__` 或以 `test/`、`tests/` 开头。
   - `export function validateSandboxFileWrites(files, { phase = 'fix', maxFiles = 12, maxTotalBytes = 200 * 1024 } = {})`：
     - `phase === 'test'`：只允许测试文件（`isTestFilePath` 且非 protected）；非测试文件返回违规 `NON_TEST_FILE_IN_TEST_PHASE`。
     - `phase === 'fix'`：禁止修改/写入任何测试文件（防 AI 篡改复现测试断言作弊，违规码 `TEST_FILE_MODIFIED_IN_FIX_PHASE`），且非 protected、非二进制异常内容（字符串长度上限）。
     - 超文件数上限（`TOO_MANY_FILES`）或总字节超限（`PATCH_TOO_LARGE`）均违规。
     - 返回 `{ ok: violations.length === 0, violations: [{ path, reasonCode }] }`。
   - `export function assertPathInsideWorktree(worktreeRoot, relPath)`：返回安全绝对路径，`path.resolve` 必须在 `path.resolve(worktreeRoot)` 之内（不能等于根），且若文件或父目录已存在，经 `fs.realpathSync` 检查不得通过符号链接逃逸出 `worktreeRoot`（拒绝 symlink 写入 `SYMLINK_WRITE_BLOCKED`）。

7. `hitl-gates.mjs`（双卡点凭证门控）
   - `export const GATE1_LABEL = 'hitl:approved-fix'`。
   - `export function isBotActor(actor)`：空、`github-actions[bot]`、`*[bot]`、`bot` 开头等返回 `true`。
   - `export function verifyGate1Approval({ ticketId, rootCauseCard, labels = [], labelActor = null, labelAppliedAt = null, stateStore })`：
     - 若无 `rootCauseCard` 或 `rootCauseCard.ticketId !== ticketId` 或无 `rootCauseHash` → `{ approved: false, reasonCode: 'INVALID_ROOT_CAUSE_CARD' }`。
     - 优先查本地审批记录 `stateStore.getApproval(ticketId)`：存在时校验 `approvedBy` 非空且非 bot（否则 `GATE1_BOT_APPROVER_FORBIDDEN`）、`rootCauseHash === rootCauseCard.rootCauseHash`（不一致 → `GATE1_HASH_MISMATCH` 拒绝，根因卡被改动后旧审批自动失效！）、`approvedAt` 为有效时间 → `{ approved: true, method: 'approval_file', approvedBy, approvedAt, rootCauseHash }`。
     - 本地审批记录不存在时检查 GitHub 标签凭证：`labels.includes(GATE1_LABEL)` 且 `labelActor` 非空非 bot 且 `labelAppliedAt` 为有效时间戳且 `labelAppliedAt >= rootCauseCard.createdAt`（标签必须在根因卡生成之后打）→ 满足则调用 `stateStore.saveApproval` 固化一份绑定该 `rootCauseHash` 的审批快照并返回 `{ approved: true, method: 'github_label', ... }`；不满足返回 `{ approved: false, reasonCode: 'GATE1_NOT_APPROVED' }`。
   - `export function assertRemotePrGate({ allowRemotePr, env = process.env, branchName, baseBranch })`：
     - `branchName` 必须匹配 `/^fix\/ai-defect-[a-zA-Z0-9-]{1,100}$/` 且不等于 `baseBranch`（防向 main 推代码）；
     - 只有 `allowRemotePr === true` **且** `env.DEFECT_TRIAGE_ENABLE_REMOTE_PR === '1'` 同时满足才返回 `{ allowed: true }`，否则 `{ allowed: false, reasonCode: 'REMOTE_PR_DISABLED_BY_DEFAULT' }`（默认 fail-closed 禁远端推送！）。
   - Gate 2 永不合并原则：`export const GATE2_RULES = Object.freeze({ autoMerge: false, allowMergeCommand: false })`；代码中**任何位置绝不调用** `gh pr merge`、`--merge`、`--auto` 合并或 GitHub merge API（审查与测试显式断言源码不包含 `gh pr merge` / `pr merge` 调用）。

8. `sandbox.mjs`（隔离 `git worktree` + 先红后绿 TDD + 熔断 + Gate 2 PR）
   - 底层命令执行：`export async function runCommand(command, args = [], { cwd, timeoutMs = 120_000, env = process.env, maxOutputBytes = 2 * 1024 * 1024 } = {})`：
     - 使用 `child_process.spawn(command, args, { cwd, shell: false, env, stdio: ['ignore', 'pipe', 'pipe'] })`（**绝不使用 shell 字符串拼接**）；收集 stdout/stderr 并各自截断保留前 `maxOutputBytes`（超出后停止拼接防爆内存）；`timeoutMs` 到点 `child.kill('SIGKILL')` 并标记 `timedOut: true`；`error`（如命令不存在）捕获并 resolve `{ code: 127, stdout, stderr: stderr + String(err.message), timedOut: false }`；正常 `close` resolve `{ code: code ?? 1, stdout, stderr, timedOut }`。**永不因非零退出码 reject**（红灯测试退出码非 0 是预期结果！）。
   - Worktree 管理：
     - `createSandboxWorktree({ repoRoot, ticketId, baseRef = 'HEAD', baseDir = path.join(os.tmpdir(), 'kk-defect-triage-worktrees'), runner = runCommand })`：
       - 分支名 `fix/ai-defect-<sanitizedTicketId>-<randomHex4>`（符合 Gate 2 正则）；
       - 确保 `baseDir` 存在，`fs.mkdtempSync(path.join(baseDir, 'wt-'))` 生成独立目录 `worktreePath`；断言 `path.resolve(worktreePath)` **不在 `repoRoot` 内且不等于 `repoRoot`**（fail-closed 保护主工作区）；
       - 执行 `git worktree add -b <branchName> <worktreePath> <baseRef>`（`baseRef` 禁止以 `-` 开头）→ 非零退出码时清理临时目录并抛错；
       - 若 `<repoRoot>/node_modules` 存在且 worktree 内无 `node_modules`，创建符号链接 `<worktree>/node_modules -> <repoRoot>/node_modules`（`node_modules` 已在 `.gitignore`，不污染 `git status`），测试即刻可跑无需重新安装依赖（也可传 `linkNodeModules: false` 关闭）；
       - 返回 `{ worktreePath, branchName }`。
     - `cleanupSandboxWorktree({ repoRoot, worktreePath, branchName = null, deleteBranch = false, runner = runCommand })`：
       - 安全守卫：拒绝 `worktreePath === repoRoot` 或 `worktreePath` 位于 `repoRoot` 内部（返回 `{ removed: false, error: 'REFUSE_CLEAN_MAIN_WORKSPACE' }` 或抛错，绝不清主目录！）；
       - `git -C repoRoot worktree remove --force <worktreePath>`（失败时 `fs.rmSync(worktreePath, { recursive: true, force: true })` 兜底再 `worktree prune`）；
       - `deleteBranch` 为 true 且 `branchName` 匹配 `/^fix\/ai-defect-[a-zA-Z0-9-]+$/` 时 `git -C repoRoot branch -D <branchName>`（**只允许删除 `fix/ai-defect-` 前缀分支，绝不删除 main/master**）；
       - 返回 `{ removed: !fs.existsSync(worktreePath), branchDeleted: boolean }`。
   - 真实变更审计 `inspectWorktreeChanges(worktreePath, runner)`：
     - 运行 `git status --porcelain=v1 -z --untracked-files=all` 解析 NUL 分隔记录（注意 `R`/`C` 重命名记录后跟 origPath，两个路径都检查！）→ 得到 `{ status, path, origPath }[]`；
     - 运行 `git diff HEAD --name-status -z`（或未提交时包含 untracked 内容）检查删除文件：任何 `D` 状态文件 → 违规 `FILE_DELETION_FORBIDDEN`（禁止删文件作弊）；
     - 检查每个变更路径 `isProtectedPath(p)`（含 `origPath`）→ 违规 `PROTECTED_PATH_MODIFIED`；
     - 统计文件数 > `MAX_CHANGED_FILES`（默认 12）→ `TOO_MANY_FILES_CHANGED`；
     - 执行 `git diff HEAD` 检查补丁总大小超 200KB → `PATCH_TOO_LARGE`，并扫描新增行（`^\+` 非 `+++`）是否含 `.skip(`、`.only(`、`xit(`、`xdescribe(`、`xtest(` → 违规 `FORBIDDEN_TEST_SKIP_OR_ONLY`（防注入跳过/独占测试作弊！）。
   - `export async function runDefectSandboxFix(options)`（核心入口）：
     - 参数：`{ ticket, rootCauseCard, repoRoot, stateStore | stateDir, labels = [], labelActor = null, labelAppliedAt = null, baseRef = 'HEAD', baseBranch = 'main', maxRetries = 3, gateCommands = [['pnpm', 'lint'], ['pnpm', 'qa:all']], relatedTestCommand = null, testCommand = null, allowRemotePr = false, worktreeBaseDir, deps = {} }`。
     - `maxRetries` 硬钳制 `1..5`（默认 3）。
     - **Gate 1 前置硬卡点**：在调用任何 `runner`（git 命令）或任何 `deps.generateReproductionTests` **之前**执行 `verifyGate1Approval`；未通过立即返回 `{ outcome: 'blocked_gate1', status: 'blocked_gate1', reasonCode, autoMerged: false, worktreeCreated: false }`（测试断言未创建任何 worktree、未调用任何 AI 生成器、未执行任何命令）。`stateStore.updateTicketStatus(ticketId, 'approved_for_fix')` 仅在 Gate 1 通过后执行。
     - 注入回调契约：
       - `deps.generateReproductionTests({ ticket, rootCauseCard, worktreeDir, attempt, previousFailure })` → `[{ path, content }]`（或 `{ files: [...] }`）；
       - `deps.generateFixPatch({ ticket, rootCauseCard, worktreeDir, attempt, previousFailure })` → `[{ path, content }]`；
       - `deps.runTests({ worktreeDir, testFiles })` → `{ code, stdout, stderr }`（默认实现用 `process.execPath` + 解析出的 `vitest.mjs` 跑 `run <testFiles>`，若 `testCommand` 提供字符串数组 `[cmd, ...args]` 则替代）；
       - `deps.pushBranch({ repoRoot, branchName, remote, baseBranch })` 与 `deps.createPullRequest({ repoRoot, baseBranch, branchName, title, body, bodyFile })`（测试注入假回调断言不推送/不开 PR；默认真实实现仅在 `assertRemotePrGate` 通过后执行：push 用 `git push -u <remote> <branchName>`（禁 `--force`），PR 用 `gh pr create --base <baseBranch> --head <branchName> --title ... --body-file ...`（**绝不 merge**））。
     - 沙箱主流程（确保任何路径都清理 worktree）：
       1. `createSandboxWorktree`，`worktreeCreated = true`，`status = 'fixing'`。
       2. 外层循环 `attempt = 1 .. maxRetries`（`previousFailure` 记录上一轮失败摘要 ≤ 6000 字符）：
          - **先红阶段**（仅当尚未拿到红灯凭证 `redFiles` 时执行）：
            - 调 `generateReproductionTests`，`validateSandboxFileWrites(files, { phase: 'test' })` 必须通过（非测试文件写入直接拒绝并记本轮失败）→ 写入沙箱文件（经 `assertPathInsideWorktree` 防逃逸）；
            - 运行复现测试 `runTests({ worktreeDir, testFiles: testPaths })`：**硬断言 `code !== 0`**！若 `code === 0`（未复现 Bug、测试在旧代码上直接通过）→ 视为本轮失败 `previousFailure = 'RED_ASSERTION_FAILED: 复现测试在未修复代码上未失败（疑似假测试）'` 并 `continue` 下一 attempt（绝不带着假红灯进入修复！）。
            - 若确实失败（`code !== 0`）→ 记录 `redLogSummary` 与 `redExitCode`，将 `redFiles` 暂存内存（含绝对安全的相对路径与内容）作为固定红灯测试凭证，`hasRedProof = true`。
          - **修复阶段**（仅 `hasRedProof` 为 true 时执行）：
            - 若 `attempt > 1` 或刚进入修复：确保沙箱是「基线 + 固定红灯测试」干净状态（`restoreCleanBaselinePreservingRedTests`：在 worktree 内执行 `git reset --hard HEAD`（cwd 严格为 worktree）并清理非红灯 untracked 文件（`git clean -fd` 仅 worktree，且 `node_modules` 在 `.gitignore` 不受影响——加 `-e node_modules` 双保险），随后重写 `redFiles`）；
            - 调 `generateFixPatch` → `validateSandboxFileWrites(files, { phase: 'fix' })`（拦截测试文件改写、保护目录、大小超限）→ 写入（`assertPathInsideWorktree`）→ 若有写入违规记入 `previousFailure` 并 `continue`；
            - 运行 `inspectWorktreeChanges`：有保护路径修改、删除文件、`.skip`/`.only`、超限或变更文件数超上限 → 记入 `previousFailure` 并 `continue`（下一轮循环开头会先恢复干净基线，违规写入不会带进下一轮，更不会流出 worktree！）。
            - **绿 1**：运行复现测试 `runTests` → 必须 `code === 0`，否则 `previousFailure` 记录失败输出并 `continue`。
            - **绿 2（关联测试）**：若提供 `relatedTestCommand` 则执行之（数组 `[cmd, ...args]`）要求 `code === 0`；若未提供且 `rootCauseCard.suggestedTestFiles` 有非复现测试的真实测试文件（上限 3 个）则一并跑 `runTests` 验证；否则跳过。
            - **绿 3（全量静态门禁 `gateCommands`）**：默认 `[['pnpm', 'lint'], ['pnpm', 'qa:all']]`，逐条 `runCommand(cmd, args, { cwd: worktreeDir, timeoutMs })` → 任一条非零则记 `previousFailure`（含哪条门禁失败与摘要）并 `continue`。
            - 全部通过 → 记录绿灯日志摘要 `greenLogSummary`，跳出循环标记 `succeeded = true`。
       3. 循环结束且 `!succeeded`（超重试熔断）：
          - `finally` 先清理 worktree 与本地沙箱分支（`deleteBranch: true`），确认 `!fs.existsSync(worktreePath)`；
          - 生成熔断诊断报告 `{ ticketId, rootCauseHash, reasonCode: 'MAX_RETRIES_EXCEEDED' 或红灯未复现原因, attempts: attemptLogs, redProofSummary, lastFailureSummary, worktreeCleaned, createdAt, manualHandoffRequired: true }` 写 `stateStore.saveReport(ticketId, 'circuit-breaker', report)`，更新工单状态 `'circuit_breaker_fused'`；调用 `deps.notifyHuman?.({ ticketId, reason: 'circuit_breaker_fused', reportPath })`（try/catch 静默保护）；
          - 返回 `{ outcome: 'fused', status: 'circuit_breaker_fused', retryAttempts: maxRetries, worktreeCleaned, manualHandoff: true, reportPath, autoMerged: false }`。
       4. 全部绿灯成功 → 提交沙箱内变更为一个修复 commit（在 worktree 内 `git add -- <changedSourceAndTestPaths...>` 仅添加已审计通过的变更文件，随后 `git -c user.name="kk-defect-triage[bot]" -c user.email="defect-triage@users.noreply.github.com" commit -m "fix(ai-defect): <安全单行标题>"`）；用 `git diff <baseRef>...HEAD`（或 `git show --stat HEAD` + `git diff HEAD~1`）导出最终 patch 文本供报告使用；
          - 清理 worktree（保留本地 `branchName` 供推送；`deleteBranch: false`）并确认 worktree 目录已删除；
          - Gate 2 分流：
            - 默认 `allowRemotePr` 未开启（或未配 `DEFECT_TRIAGE_ENABLE_REMOTE_PR=1`）：将 patch 保存至 `stateStore` 报告目录（`.patch` 文件），生成 PR 描述草稿（含根因卡、TDD 先红后绿日志、CI 门禁报告与 patch 文件路径）保存 `.body.md` 与报告 JSON，本地沙箱分支保留（供人工本地 checkout 查看，报告附分支名与 patch 路径）或删除？本地分支保留给开发者 review（不影响主工作区 HEAD，因为 worktree 已移除，主工作区仍在 main）。返回 `{ outcome: 'ready_for_manual_pr', status: 'ready_for_manual_pr', branch: branchName, patchFile, prBodyFile, reportPath, pushed: false, prUrl: null, autoMerged: false, worktreeCleaned: true }`，工单状态 `ready_for_manual_pr`（**绝不自动开 PR、绝不自动合并**）。
            - `assertRemotePrGate` 明确允许远端 PR 时：调用 `pushBranch`（推 `fix/ai-defect-*` 分支到 `origin`，禁 force）与 `createPullRequest`（仅 `gh pr create` 创建待 Review PR，body 含完整根因卡/先红后绿日志/CI 门禁/Diff 报告）→ 推送成功后可删除本地临时分支清理现场；返回 `{ outcome: 'pr_created', status: 'awaiting_human_pr_merge', branch: branchName, prUrl, pushed: true, reportPath, autoMerged: false, worktreeCleaned: true }`，工单状态 `awaiting_human_pr_merge`（**由人类在 GitHub 点击合并 = Gate 2，系统永不 merge**）。

9. `ai-client.mjs`（可选 HTTP LLM 客户端，自包含解耦）
   - `createHttpAiClient({ apiKey, apiUrl, model, timeoutMs = 15000, fetchImpl = fetch })`：
     - `apiUrl` 必须经过本地 SSRF 校验（`https:` 公网域名；拦截 `localhost`/`127.*`/`10.*`/`192.168.*`/`172.16-31.*`/`169.254.*`/IPv6 私网/`.local`/`.internal`/单标签主机/userinfo，非 HTTPS 拦截）后才允许携带 `Authorization: Bearer <apiKey>` 发送 POST `/chat/completions`；
     - 带 `AbortSignal.timeout(timeoutMs)` 硬超时；非 2xx 返回 null 或抛出带安全文案错误（不含 body 原文与密钥，由上层 `triage` / 默认生成器捕获降级）；返回 `data.choices?.[0]?.message?.content || ''`。
   - 若配置了 `aiClient`，为沙箱提供默认 LLM 版 `generateReproductionTests` 与 `generateFixPatch`（要求 LLM 返回 JSON `{ "files": [{ "path": "...", "content": "..." }] }` 并做 JSON 提取与路径白名单校验；测试注入自定义生成器时不走网络）。

10. `cli.mjs`（命令行入口，`#!/usr/bin/env node`，chmod 可执行非必需 `node ...` 调用）
    - 用法：`node tools/defect-triage/cli.mjs <command> [options]`，支持 `--key value` 与 `--key=value` 参数解析（纯手写小解析器，零依赖）。
    - 子命令：
      - `serve [--port 8789] [--host 127.0.0.1] [--state-dir .defect-triage]`：从环境变量 `DEFECT_TRIAGE_WEBHOOK_SECRET` 读密钥（缺失直接报错退出码 1，绝不无密钥裸奔），启动 Webhook 服务；收到新 ticket 时自动调用 `triageTicket`（有 AI 配置用 `createHttpAiClient`，无配置走确定性启发式），收到审批 `label_event`（`hitl:approved-fix`）时仅记录审批凭证（绑定当前已落盘根因卡 hash，等 `fix` 命令显式执行或配置 `--auto-fix-on-label` 才触发沙箱修复，默认收到标签也不自动修——更稳）。
      - `triage --ticket-json <file>`（或 `--title ... --body ... --id ...`）：读取工单 JSON 执行 `triageTicket` 并打印 JSON 结果。
      - `approve --ticket-id <id> --by <humanName> [--note ...]`：显式人工命令（且必须传 `--by` 为具体人类名、非 bot；可选要求 `--confirm yes`？设计上 `approve` 本身就是显式人工命令，要求 `--by` 必填非 bot 即可，CLI 文档说明由研发本人执行）读取 `stateStore.getCard` 当前根因卡，调用 `stateStore.saveApproval` 绑定其 `rootCauseHash` 写入审批凭证；若根因卡不存在退出码 1。
      - `fix --ticket-id <id> [--base-ref HEAD] [--allow-remote-pr]`：从 `stateStore.getTicket` 与 `stateStore.getCard` 读取已持久化工单与已冻结根因卡，连同本地审批记录（或标签参数）调用 `runDefectSandboxFix`（走与测试相同的 Gate 1 校验；默认不推远端、只产出 patch 与 PR 草稿；`--allow-remote-pr` 且环境 `DEFECT_TRIAGE_ENABLE_REMOTE_PR=1` 才允许远端 push + `gh pr create`，永不 merge）。打印结果 JSON，`outcome === 'blocked_gate1'` 或 `'fused'` 时退出码非 0（`blocked_gate1` → 2，`fused` → 3，`ready_for_manual_pr`/`pr_created` → 0）以便 CI 准确感知。
      - `status --ticket-id <id>`：打印工单状态、根因卡与审批状态 JSON。
    - 默认 AI 生成器在 CLI `fix` 时若提供 `aiClient` 则使用 LLM 生成测试/补丁，未配置 `aiClient` 时退出码 1 明确提示「未配置 AI 生成客户端」（测试全走注入生成器，绝不需要真实 LLM）。

11. `.github/workflows/defect-triage-hitl.yml`（双卡点 GitHub Actions 编排）
    - 触发：
      - `issues: types: [opened, reopened]` → Job `triage`（仅分诊，绝不自动修）；
      - `issues: types: [labeled]` 且 Job 级 `if: github.event.action == 'labeled' && github.event.label.name == 'hitl:approved-fix'` → Job `approved_fix`（**卡点一：人工打 `hitl:approved-fix` 标签**）；
      - `workflow_dispatch`（`inputs.issue_number` 必填数字、`inputs.allow_remote_pr` 默认 false）→ Job `manual_fix`（仍需卡点一审批通过才能过 CLI Gate 1）。
    - `concurrency: { group: defect-triage-hitl-${{ github.event.issue.number || github.event.inputs.issue_number }}-${{ github.workflow }}-${{ github.job }}`（分诊与修复互不取消，`approved_fix` 对同一 issue `cancel-in-progress: false` 防并发双沙箱）。
    - `permissions`：默认顶层 `contents: read`；`triage` job `issues: write`（用于写回分诊结果评论/标签）；`approved_fix` job `contents: write`（推修复分支）与 `pull-requests: write`（仅创建 PR），**workflow 中绝不包含 `gh pr merge` 或 `automerge` 合并步骤**！
    - 步骤基线对齐仓库 CI：`actions/checkout@v4`（`fetch-depth: 0` 供 git worktree / diff 对比 base commit）、`pnpm/action-setup@v4`、`actions/setup-node@v4`（`node-version: '22'`, `cache: 'pnpm'`）、`pnpm install --frozen-lockfile`、OPA `v1.23.2` SHA256 校验安装（与 `ci-test.yml` 相同）。
    - 数据交接：由于 GitHub Actions 每次触发都是新 runner（本地 `.defect-triage/` 状态文件不在两次 workflow 运行间持久化），必须在 workflow 间**通过持久媒介传递根因卡与审批凭证**：
      - `triage` job 把根因卡 JSON 以隐藏标记块（如 `<!-- defect-triage-root-cause-card:{base64} -->`）发布/更新到 Issue 评论（用 `actions/github-script@v7` 创建评论）或 Issue 自定义字段；**简化且稳健**：将根因卡 JSON base64 编码存入 Issue 评论的 HTML 注释标记中，并将 `ticket.json` 一并编码或直接用 GitHub Issue body/comment 重建。
      - 更简单、可测试、无状态漂移的方案：`triage` job 运行 `cli.mjs triage` 得到 `triage-result.json`，用脚本把 `rootCauseCard`（含 `rootCauseHash` 和 `createdAt`）写入 Issue 评论 HTML 注释（仅人类可见性低、机器可精确解析）；`approved_fix` job 触发时先运行 CLI `extract-card` 或内嵌 Node 脚本（`node tools/defect-triage/github-state.mjs extract-card`）通过 GitHub API（`gh api repos/{owner}/{repo}/issues/{n}/comments` 用 `GH_TOKEN`）读取最新一条含标记的根因卡评论 → 校验 `rootCauseHash` → 恢复落盘到 runner 的 `stateStore.saveCard`（同时落一张工单记录），然后把当前 Issue 的 `labels` 名称列表和触发者 `github.event.sender.login`（人工打标者）与标签事件时间传入 `cli.mjs fix --ticket-id ... --label ... --label-actor ... --label-applied-at ...` —— **CLI `fix` 内部仍强制执行 `verifyGate1Approval`**（要求 `labelActor` 非 bot、时间 `>= card.createdAt`、标签在 labels 列表中），形成「workflow if 标签判断 + CLI 内哈希/非 bot/时间戳三重卡点」双层门控！
      - 这样 GitHub `labeled` 事件中 `labelActor` 来自 `github.event.sender.login`（真实打标签的人，不是 bot），`labelAppliedAt` 来自 `github.event.issue.updated_at` 或当前运行时间（晚于卡 `createdAt`），自然满足时间约束，且每次运行可重建状态、完全支持无状态 GitHub runner！
      - `manual_fix`（`workflow_dispatch`）同样先从 GitHub Issue 评论恢复根因卡并校验当前 Issue labels 含 `hitl:approved-fix`（`labelActor` 用 `github.event.inputs` 或 `github.actor`——**注意 `workflow_dispatch` 的 `github.actor` 是点 Run workflow 的人而非打标签的人，安全起见对 manual dispatch 要求 `approvals` 审批记录文件或检查 labels 且要求 `labelActor` 由打标记录获取**：简化——manual dispatch 也只允许在 Issue 已有 `hitl:approved-fix` 标签且从 Issue timeline API `gh api .../timeline` 查到 `labeled` 事件的 actor 与时间，否则 Gate 1 拒绝！用 GitHub timeline `labeled` 事件查真实 `actor.login` 和 `created_at` 最准确：`approved_fix` 与 `manual_fix` 统一通过 `gh api repos/{owner}/{repo}/issues/{issue_number}/timeline --paginate` 提取最后一次 `hitl:approved-fix` 的 `labeled` 事件 `{ actor, created_at }` 作为 Gate 1 凭证传给 CLI，证据链 100% 来自 GitHub 真实审计记录，无法由触发者自报伪造！这个设计非常干净、真实可运行且安全）。
    - 新增辅助脚本 `tools/defect-triage/github-bridge.mjs`（纯 Node 内置 `fetch` + `execFile` 调 `gh`/`curl`? 直接用 `fetch` 调 `https://api.github.com` 更干净、不用 `gh` 二进制依赖——但 `createPullRequest` 默认用 `gh pr create`（CI runner 预装 `gh` 且配好 `GH_TOKEN`）或 GitHub REST API `POST /repos/{owner}/{repo}/pulls`（用 `fetch` + `GITHUB_TOKEN`，零外部 CLI 依赖）——用 **GitHub REST API via `fetch`** 实现 `pushBranch`（仍用 `git push`）和 `createPullRequest`（REST API `POST https://api.github.com/repos/{owner}/{repo}/pulls`，**绝不调用 `/merge` 端点**！）更可控、纯 ESM、可在单测里用 `fetchImpl` stub 断言 URL 绝不包含 `/merge`、方法仅 POST 到 `/pulls`！非常棒：`github-bridge.mjs` 内所有 GitHub API 请求使用 `assertSafeGithubApiUrl` 校验域名固定 `https://api.github.com` + 硬超时，绝不触碰 `/merge`）。

12. `README.md`（`tools/defect-triage/README.md` 中文使用文档）
    - 简明中文说明：定位（仓内独立研发工具链，不进 Pages/Workers 主业务）、架构流程图（文字）、三路分诊规则、Gate 1（`hitl:approved-fix` 标签或 CLI `approve`）与 Gate 2（仅开 PR，永不自动合并）、写保护清单、Webhook 密钥配置与 curl 测试示例、CLI 各命令示例、GitHub Actions Secrets 说明（`GITHUB_TOKEN` 自带、`DEFECT_TRIAGE_AI_API_KEY`/`AI_API_KEY` 等可选）、安全与边界声明。

## 3. 测试规划（`test/__tests__/defect-triage-*.test.js`，全部零真实外网、零污染主工作区）

1. `defect-triage-webhook.test.js`：
   - HMAC 正确签名 200/202 处理；错误签名/缺密钥/篡改 body 401；无 secret 构造 server 直接 throw；非 POST 405、错路径 404。
   - 超大 `Content-Length` 与 chunked 超大请求体返回 413（不进入业务回调）；非法 JSON 400。
   - 幂等去重：同一 `deliveryId` 或同一 `ticketId + bodyHash` 连续发送 2 次，第二次 `duplicate: true`，`onTicket` 仅被调用 1 次；不同 ticket 都处理；重启/新建 store 实例后持久化去重仍生效（落盘文件验证）。
   - GitHub `opened` → `ticket`，GitHub `labeled` `hitl:approved-fix` → `label_event`（`isApprovalLabel: true`），飞书 `url_verification` 在验签通过后回 challenge、验签失败 401，飞书文本消息解析 `content` JSON，企业微信 `text.content` 解析，通用 JSON 解析。
2. `defect-triage-triage.test.js`：
   - 状态存储原子写与损坏 JSON 自愈、`safeTicketId` 路径穿越防护（`../../evil` 不会写出 `stateDir`）、需求池同 `ticketId` 幂等 upsert 不重复。
   - `buildRepositoryIndex` 在真实仓库根目录只读扫描返回非空 `routes/services/views/docs`；`filterExistingPaths` 过滤不存在/越界路径；仓库索引扫描前后 `git status` 不变（只读证明）。
   - 三路分诊：启发式准确区分操作咨询（→ `usage_inquiry` + 引用真实文档）、新需求（→ `feature_request` 归档需求池幂等）与 Bug（→ `suspected_bug` 生成含 `candidateFiles`/`callChain`/`reproductionHypothesis`/`riskLevel`/`rootCauseHash` 根因卡且工单状态为 `awaiting_gate1_approval`）；候选文件与文档引用全部真实存在。
   - AI 分诊客户端成功 JSON → 采纳 `lane`（如 AI 判为 `feature_request` 而文本像 bug，以合法 AI lane 为准但引用路径仍代码过滤）；AI 超时/抛错/返回非 JSON/非法 lane → 静默回退启发式（`usedFallback: true`）且不抛错。
3. `defect-triage-sandbox.test.js`（全部在 `os.tmpdir()` 临时创建的微型 git 仓库中执行真实 `git` 命令，测试后清理；绝不修改 KK-Image 主工作区！）：
   - `protected-paths` 全规则断言：`policy/authz.rego`、`migrations/0134_x.sql`、`.github/workflows/defect-triage-hitl.yml`、`wrangler.toml`、`package.json`、`pnpm-lock.yaml`、`.env`、`.env.production`、`scripts/qa/check-dag-cycles.mjs`、`functions/lib/authz/generated/policy-artifact.wasm`、`../outside.js`、`/abs.js` 全部 `isProtectedPath` 为 true；普通 `src/foo.js` 为 false；`phase='test'` 写 `src/foo.js` 拒绝、`phase='fix'` 写 `foo.test.js` 拒绝。
   - **Gate 1 拦截**：无审批记录/无标签 → 返回 `blocked_gate1`，且 `deps.generateReproductionTests`、`runner` 均未调用、无任何 worktree 创建；bot 审批者（`labelActor: 'github-actions[bot]'`）拒绝；审批记录 `rootCauseHash` 不匹配（改过根因卡）→ `GATE1_HASH_MISMATCH` 拒绝；`labelAppliedAt < card.createdAt`（打标签早于卡生成）→ 拒绝。
   - **真实 git worktree 先红后绿 TDD 成功路径**（临时 git 仓含 `calc.mjs` 导出错误 `sum(a,b){return a-b}`，测试生成器写 `sum.test.mjs` 断言 `sum(2,3)===5`，修复生成器把 `calc.mjs` 改为 `a+b`；`testCommand` 用 `node --test`（Node 内置测试运行器，无需 node_modules/vitest！毫秒级运行）或 `node <testFile>` 断言退出码）：
     - 硬断言复现测试在旧代码上失败（`redProof` 记录 exitCode 非 0），修复后转绿（exitCode 0），门禁命令（注入轻量 `node -e` 检查）通过；
     - 默认 `allowRemotePr: false` → 不推远端、不开 PR（注入的 `pushBranch`/`createPullRequest` 零调用），导出 `.patch` 与 PR body 文件，`outcome === 'ready_for_manual_pr'`、`autoMerged === false`；worktree 目录已清理删除，主仓 `git status` 干净、仍在 `main` 分支且 `calc.mjs` 原内容未变（主工作区零污染铁证）；
     - 开启 `allowRemotePr: true` + 注入 env `DEFECT_TRIAGE_ENABLE_REMOTE_PR: '1'` → 注入 `pushBranch`/`createPullRequest` 被各调用 1 次，返回 `outcome === 'pr_created'`、`autoMerged === false`、状态 `awaiting_human_pr_merge`；未开 env 标志即使 `allowRemotePr: true` 也拒绝远端推送（`REMOTE_PR_DISABLED_BY_DEFAULT`）。
   - **假红灯拒绝**：`generateReproductionTests` 生成永远通过的测试（断言 `1===1`）→ 系统硬断言红灯失败，绝不进入 `generateFixPatch`（断言 fix 生成器零调用），最终熔断 `outcome: 'fused'`。
   - **修复阶段篡改测试/写保护拦截**：`generateFixPatch` 尝试改 `migrations/0001.sql` 或 `package.json` 或修改复现测试断言文件 → 被 `validateSandboxFileWrites` / `inspectWorktreeChanges` 拦截，不进入绿灯通过，最终熔断且 patch 不外泄；主仓这些文件原封不动。
   - **删除文件/注入 `.skip` 作弊拦截**：构造 `inspectWorktreeChanges` 或直接在工作树内由恶意 `generateFixPatch` 之外的副作用（或生成补丁写空内容+删除）测试 `inspectWorktreeChanges` 对 `rm` 文件、`git mv` 保护文件、测试加 `it.skip` 的检测结果为违规。
   - **超重试熔断与清理**：`maxRetries: 3`，fix 补丁始终让测试失败 → 调用 `generateFixPatch` 次数恰好 ≤ 3，`outcome === 'fused'`、`manualHandoff: true`、诊断报告落盘存在且 `worktreeCleaned === true`、`deps.notifyHuman` 被调用 1 次、worktree 目录与本地 `fix/ai-defect-*` 分支均已删除、主仓无残留分支。

## 4. 验收标准（DoD）

- [x] `tools/defect-triage/` 与 `.github/workflows/defect-triage-hitl.yml` 完全独立于 `functions/`/`src/` 运行时（已用 grep 核实主业务代码零引用 `defect-triage`）。零新增 npm 依赖、未改 `package.json`/`pnpm-lock.yaml`。
- [x] Webhook HMAC 验签（`timingSafeEqual`）、密钥缺失 fail-closed、body 字节上限（Content-Length 与分块）、JSON 前验签、跨实例持久化幂等去重与 GitHub/飞书/企微/通用四源适配测试全过（`defect-triage-webhook.test.js` 8 用例）。
- [x] 三路分诊与引用路径存在性硬过滤、根因卡哈希生成、AI 超时/异常回退测试全过（`defect-triage-triage.test.js` 14 用例）。
- [x] 双卡点测试：Gate 1 无凭证/哈希不符/bot/早于卡时间/卡片篡改全拦截且零副作用；Gate 2 默认禁远端推送、`DEFECT_TRIAGE_ENABLE_REMOTE_PR` 双开关、只开 PR 源码与测试双重验证永不调用 merge。
- [x] 临时 git 仓真实 `git worktree` 先红后绿 TDD、假红灯拒绝、测试篡改与保护路径拦截、超重试熔断清理与报告落盘、主工作区零污染测试全过（经独立 `trellis-check` 安全加固补充 11 用例后，`defect-triage-*.test.js` 四个文件共 52 用例全绿）。
- [x] `.github/workflows/defect-triage-hitl.yml` 经 `js-yaml` 解析通过且内嵌 5 个 `run` 块均通过 `bash -n` 语法检查，含 `hitl:approved-fix` 条件、timeline 真实打标审计与 CLI 二次卡点。
- [x] `pnpm lint`、`npx eslint tools/defect-triage test/__tests__/defect-triage-*.test.js`、`pnpm typecheck:frontend`、`npx tsc --noEmit -p tsconfig.backend.json`、`pnpm qa:all`、`pnpm test:audit`、`pnpm build` 全通过；`pnpm test:unit:run` 4981 通过，仅剩 2 个已知 `HEAD` 基线失败（零新增失败；注：一次运行曾因 WorkBuddy 沙箱文件系统 broker IPC 瞬态连接拒绝在 0.7s 启动失败，重跑即正常通过）。
- [x] 独立 `trellis-check` 安全复核完成（修复 8 项安全/边界问题：哈希 `undefined` 字段回读一致性、`createdAt` 缺失拒绝、符号链接 realpath 防误伤、参数注入防护、编码 `/merge` 与 `/merges` 端点拦截、webhook 日志脱敏、AI 端点 IPv4-mapped IPv6/链路本地拦截、workflow 补传 `ISSUE_NUMBER`）。本地提交（不 push、不触发远端 workflow）。

## Out of Scope

- 不自动合并 PR（任何模式下都不合并）。
- 不修改 `package.json` / `pnpm-lock.yaml` 增加依赖（零外部依赖纯 Node 内置实现）。
- 不对 GitHub 远端真实创建 Issue/PR 或推送分支（所有测试远端动作均注入 stub 或输出本地 patch）。
