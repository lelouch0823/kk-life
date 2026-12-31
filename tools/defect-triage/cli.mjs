#!/usr/bin/env node
/**
 * tools/defect-triage/cli.mjs
 *
 * 跨部门 AI 缺陷分诊与双卡点 HITL 命令行入口（零第三方依赖，Node >= 20）。
 *
 * 子命令：
 * - serve                     启动本地 HMAC 鉴权 Webhook 接收服务（需 DEFECT_TRIAGE_WEBHOOK_SECRET）
 * - triage                    对单个工单做三路分诊（usage_inquiry / feature_request / suspected_bug）
 * - approve                   研发本人显式批准当前根因卡（写入绑定 rootCauseHash 的审批凭证 = Gate 1）
 * - fix                       执行 Gate 1 校验后进入隔离 worktree TDD 沙箱（默认仅产出本地 patch，Gate 2 需显式开启）
 * - status                    查看工单、根因卡与审批状态
 * - github-context            GitHub Actions 辅助：从 Issue 评论恢复根因卡并读取 timeline 标签审批审计
 * - github-post-card          GitHub Actions 辅助：将根因卡写入 Issue 评论（携带隐藏标记供跨 job 恢复）
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { StateStore } from './state-store.mjs';
import { createDefectWebhookServer } from './webhook.mjs';
import { triageTicket } from './triage.mjs';
import { createHttpAiClient } from './ai-client.mjs';
import { verifyGate1Approval, recordLocalApproval } from './hitl-gates.mjs';
import { runDefectSandboxFix } from './sandbox.mjs';
import { createLlmSandboxGenerators } from './llm-generators.mjs';
import {
  fetchLatestRootCauseCardFromIssue,
  postRootCauseCardComment,
  fetchIssueLabelsAndApprovalAudit,
  fetchGithubCollaboratorPermission,
} from './github-bridge.mjs';
import { isProtectedPath, normalizeRelPath } from './protected-paths.mjs';
import { buildGithubTicketId } from './ticket-id.mjs';
import { TICKET_STATUS } from './ticket-status.mjs';

const kebabToCamel = (key) => String(key).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());

export function parseCliArgs(argv = []) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith('--') ? args.shift() : '';
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('--')) continue;
    const eqIdx = token.indexOf('=');
    let rawKey;
    let value;
    if (eqIdx !== -1) {
      rawKey = token.slice(2, eqIdx);
      value = token.slice(eqIdx + 1);
    } else {
      rawKey = token.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i += 1;
      } else {
        value = true;
      }
    }
    options[kebabToCamel(rawKey)] = value;
  }
  return { command, options };
}

function resolveRepoRoot(options) {
  return path.resolve(String(options.repoRoot || process.cwd()));
}

function resolveStateStore(options, repoRoot) {
  const stateDir = String(options.stateDir || path.join(repoRoot, '.defect-triage'));
  return new StateStore({ stateDir });
}

function resolveDefaultAiClient(env = process.env, overrides = {}) {
  if (typeof overrides.aiClient === 'function') return overrides.aiClient;
  const apiKey = env.DEFECT_TRIAGE_AI_API_KEY || env.AI_API_KEY || '';
  const apiUrl = env.DEFECT_TRIAGE_AI_URL || env.AI_API_URL || '';
  const model = env.DEFECT_TRIAGE_AI_MODEL || env.AI_MODEL || '';
  if (!apiKey || !apiUrl || !model) return null;
  try {
    return createHttpAiClient({
      apiKey,
      apiUrl,
      model,
      timeoutMs:
        Number(env.DEFECT_TRIAGE_AI_TIMEOUT_MS) > 0
          ? Number(env.DEFECT_TRIAGE_AI_TIMEOUT_MS)
          : 60000,
    });
  } catch {
    return null;
  }
}

function buildTicketFromOptions(options) {
  if (options.ticketJson) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(String(options.ticketJson)), 'utf8'));
    const labels = Array.isArray(raw.labels) ? raw.labels : [];
    const id =
      raw.ticketId ||
      raw.id ||
      `t-${crypto.createHash('sha256').update(JSON.stringify(raw)).digest('hex').slice(0, 12)}`;
    return { ...raw, ticketId: String(id), labels };
  }
  const labels =
    typeof options.labels === 'string'
      ? options.labels
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : Array.isArray(options.labels)
        ? options.labels
        : [];
  const title = String(options.title || '');
  const body = String(options.body || '');
  const fallbackId = `cli-${crypto.createHash('sha256').update(`${title}\n${body}`).digest('hex').slice(0, 12)}`;
  return {
    ticketId: String(options.ticketId || options.id || fallbackId),
    title: title || '命令行提交工单',
    body,
    labels,
    source: String(options.source || 'cli'),
  };
}

function toBoolean(value) {
  return value === true || value === 'true' || value === '1' || value === 'yes';
}

function isExistingNonEscapingRepoPath(repoRoot, input) {
  if (typeof input !== 'string' || isProtectedPath(input)) return false;
  const rel = normalizeRelPath(input);
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:\//.test(rel)) return false;
  const rootAbs = path.resolve(repoRoot);
  const abs = path.resolve(rootAbs, rel);
  if (abs === rootAbs || !abs.startsWith(rootAbs + path.sep) || !fs.existsSync(abs)) return false;
  try {
    const rootReal = fs.realpathSync(rootAbs);
    const absReal = fs.realpathSync(abs);
    return absReal !== rootReal && absReal.startsWith(rootReal + path.sep);
  } catch {
    return false;
  }
}

/**
 * 恢复根因卡后二次校验文件路径，防走私卡借 AI/修复器之手修改保护目录或越界路径。
 * candidateFiles 任一非法即整卡拒绝（不改写卡字段以免破坏 rootCauseHash 完整性）；
 * recommendedFixScope 拒绝保护路径/非字符串，非现存普通条目仅在返回的 validFixScope 中过滤。
 */
export function validateCardPathsForRepo(card, repoRoot) {
  const invalidPaths = [];
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    return { ok: false, reasonCode: 'CARD_PATH_INVALID_PAYLOAD', invalidPaths };
  }
  if (card.candidateFiles !== undefined && !Array.isArray(card.candidateFiles)) {
    return { ok: false, reasonCode: 'CARD_CANDIDATE_FILES_INVALID', invalidPaths };
  }
  for (const item of card.candidateFiles || []) {
    if (typeof item !== 'string' || isProtectedPath(item)) {
      invalidPaths.push(String(item ?? ''));
      return {
        ok: false,
        reasonCode:
          typeof item === 'string' && isProtectedPath(item)
            ? 'CARD_PROTECTED_PATH'
            : 'CARD_CANDIDATE_PATH_INVALID',
        invalidPaths,
      };
    }
    if (!isExistingNonEscapingRepoPath(repoRoot, item)) {
      invalidPaths.push(item);
      return { ok: false, reasonCode: 'CARD_CANDIDATE_PATH_NOT_EXISTING', invalidPaths };
    }
  }

  const scope = card.recommendedFixScope;
  if (scope !== undefined && !Array.isArray(scope)) {
    return { ok: false, reasonCode: 'CARD_FIX_SCOPE_INVALID', invalidPaths };
  }
  const validFixScope = [];
  for (const item of scope || []) {
    if (typeof item !== 'string' || isProtectedPath(item)) {
      invalidPaths.push(String(item ?? ''));
      return { ok: false, reasonCode: 'CARD_PROTECTED_FIX_SCOPE', invalidPaths };
    }
    if (isExistingNonEscapingRepoPath(repoRoot, item)) validFixScope.push(normalizeRelPath(item));
  }
  return { ok: true, reasonCode: null, invalidPaths, validFixScope };
}

/**
 * 执行 CLI 主逻辑，返回数字退出码；若 opts.returnHandle 为 true，serve 命令返回 `{ code, server }` 供测试关闭。
 */
export async function main(argv = process.argv.slice(2), opts = {}) {
  const { command, options } = parseCliArgs(argv);
  const env = opts.env || process.env;
  const stdout = opts.stdout || ((text) => process.stdout.write(text));
  const stderr = opts.stderr || ((text) => process.stderr.write(text));
  const printJson = (obj) => stdout(JSON.stringify(obj, null, 2) + '\n');

  try {
    switch (command) {
      case 'serve': {
        const secret = String(options.secret || env.DEFECT_TRIAGE_WEBHOOK_SECRET || '');
        if (!secret) {
          stderr('Error: DEFECT_TRIAGE_WEBHOOK_SECRET is required (fail-closed).\n');
          printJson({ outcome: 'error', status: 'error', reasonCode: 'MISSING_WEBHOOK_SECRET' });
          return 1;
        }
        const repoRoot = resolveRepoRoot(options);
        const stateStore = resolveStateStore(options, repoRoot);
        const aiClient = resolveDefaultAiClient(env, opts);
        const autoFixOnLabel = toBoolean(options.autoFixOnLabel);

        const assertNotAborted = (ctx) => {
          if (ctx?.signal?.aborted) {
            throw new Error('Webhook handler cancelled by timeout signal');
          }
        };

        const onTicket =
          opts.onTicket ||
          (async (ticket, ctx = {}) => {
            assertNotAborted(ctx);
            const res = await triageTicket({
              ticket,
              repoRoot,
              stateStore: ctx?.stateStore || stateStore,
              aiClient,
              signal: ctx.signal || null,
            });
            assertNotAborted(ctx);
            return {
              ticketId: res.ticketId,
              lane: res.lane,
              status: res.status,
            };
          });

        const verifyApproverPerm =
          typeof opts.verifyGithubApproverPermission === 'function'
            ? opts.verifyGithubApproverPermission
            : fetchGithubCollaboratorPermission;

        const onLabelEvent =
          opts.onLabelEvent ||
          (async (eventInfo, ctx = {}) => {
            assertNotAborted(ctx);
            const ticketId = eventInfo.ticket?.ticketId || eventInfo.ticketId;
            const labelActor = eventInfo.actor || eventInfo.labelActor;
            const labelAppliedAt = eventInfo.labelAppliedAt || Date.now();
            const card = ticketId ? stateStore.getCard(ticketId) : null;
            if (eventInfo.isApprovalLabel && eventInfo.label === 'hitl:approved-fix' && card) {
              // 仅允许 GitHub 真实人类 User 账号触发审批，拒绝 Bot 或非 User
              if (eventInfo.actorType !== 'User') {
                return {
                  approved: false,
                  autoFixTriggered: false,
                  reasonCode: 'GATE1_NON_USER_LABEL_ACTOR',
                };
              }

              // 对已加载根因卡强制二次路径校验，防走私路径进入沙箱
              const pathCheck = validateCardPathsForRepo(card, repoRoot);
              if (!pathCheck.ok) {
                return {
                  approved: false,
                  autoFixTriggered: false,
                  reasonCode: pathCheck.reasonCode,
                  invalidPaths: pathCheck.invalidPaths,
                };
              }

              // 若配置了 GitHub repo + token（或开启自动修复），强制核验审批人仓库 write/maintain/admin 权限
              const repoFullName = String(
                eventInfo.ticket?.repoFullName || options.repo || env.GITHUB_REPOSITORY || ''
              ).trim();
              const ghToken = String(
                options.githubToken || options.token || env.GITHUB_TOKEN || env.GH_TOKEN || ''
              ).trim();
              let permissionVerified = false;
              let labelPermission = null;
              if (repoFullName && ghToken) {
                const perm = await verifyApproverPerm({
                  repoFullName,
                  username: String(labelActor || ''),
                  token: ghToken,
                  fetchImpl: opts.fetchImpl || fetch,
                });
                if (!perm?.allowed) {
                  return {
                    approved: false,
                    autoFixTriggered: false,
                    reasonCode: 'GATE1_LABEL_ACTOR_NO_REPO_PERMISSION',
                    labelPermission: perm?.permission || null,
                  };
                }
                permissionVerified = true;
                labelPermission = perm.permission || null;
              } else if (autoFixOnLabel && repoFullName) {
                return {
                  approved: false,
                  autoFixTriggered: false,
                  reasonCode: 'GATE1_MISSING_GITHUB_TOKEN_FOR_PERMISSION_CHECK',
                };
              }

              const eventLabels =
                Array.isArray(eventInfo.labels) && eventInfo.labels.length > 0
                  ? eventInfo.labels
                  : [eventInfo.label];
              const gate = verifyGate1Approval({
                ticketId,
                rootCauseCard: card,
                labels: eventLabels,
                labelActor,
                labelAppliedAt,
                stateStore,
              });
              if (gate.approved) {
                assertNotAborted(ctx);
                stateStore.updateTicketStatus(ticketId, TICKET_STATUS.APPROVED_FOR_FIX, {
                  approvalMethod: 'github_label',
                  labelActor,
                  labelAppliedAt: eventInfo.labelAppliedAt ?? labelAppliedAt,
                  labelPermission,
                  labelPermissionVerified: permissionVerified,
                });
                if (autoFixOnLabel) {
                  const generators =
                    opts.generators ||
                    (aiClient
                      ? createLlmSandboxGenerators({ aiClient })
                      : { generateReproductionTests: null, generateFixPatch: null });
                  const fixRes = await runDefectSandboxFix({
                    ticket: eventInfo.ticket || { ticketId },
                    rootCauseCard: card,
                    repoRoot,
                    stateStore,
                    labels: eventLabels,
                    labelActor,
                    labelAppliedAt,
                    allowRemotePr: toBoolean(options.allowRemotePr),
                    signal: ctx.signal,
                    env,
                    generateReproductionTests: generators.generateReproductionTests,
                    generateFixPatch: generators.generateFixPatch,
                  });
                  return {
                    approved: true,
                    autoFixTriggered: true,
                    outcome: fixRes.outcome,
                    permissionVerified,
                  };
                }
              }
              return {
                approved: gate.approved,
                autoFixTriggered: false,
                reasonCode: gate.reasonCode || null,
                permissionVerified,
              };
            }
            return {
              recorded: true,
              isApprovalLabel: Boolean(eventInfo.isApprovalLabel),
              autoFixTriggered: false,
            };
          });

        const server = createDefectWebhookServer({
          secret,
          host: String(options.host || '127.0.0.1'),
          port: Number(options.port || 8789),
          maxBodyBytes: Number(options.maxBodyBytes || 256 * 1024),
          stateStore,
          onTicket,
          onLabelEvent,
          logger: console,
          handlerTimeoutMs:
            Number(options.handlerTimeoutMs) > 0 ? Number(options.handlerTimeoutMs) : 30000,
        });
        const host = String(options.host || '127.0.0.1');
        const port = Number(options.port || 8789);
        await new Promise((resolve, reject) => {
          const onError = (err) => reject(err);
          server.once('error', onError);
          server.listen(port, host, () => {
            server.off('error', onError);
            resolve();
          });
        });
        printJson({
          ok: true,
          listening: true,
          host,
          port: server.address()?.port || port,
          aiEnabled: Boolean(aiClient),
        });
        if (opts.returnHandle) return { code: 0, server };
        return 0;
      }

      case 'triage': {
        const repoRoot = resolveRepoRoot(options);
        const stateStore = resolveStateStore(options, repoRoot);
        const ticket = buildTicketFromOptions(options);
        const aiClient = resolveDefaultAiClient(env, opts);
        const res = await triageTicket({
          ticket,
          repoRoot,
          stateStore,
          aiClient,
          ...(opts.triageOverrides || {}),
        });
        printJson(res);
        return 0;
      }

      case 'approve': {
        const repoRoot = resolveRepoRoot(options);
        const stateStore = resolveStateStore(options, repoRoot);
        const ticketId = String(options.ticketId || '');
        const approvedBy = String(options.by || '');
        if (!ticketId || !approvedBy) {
          stderr('Usage: approve --ticket-id <id> --by <humanName>\n');
          printJson({ outcome: 'error', status: 'error', reasonCode: 'INVALID_APPROVE_ARGS' });
          return 1;
        }
        const card = stateStore.getCard(ticketId);
        if (!card) {
          stderr(`Error: 未找到工单 ${ticketId} 的根因卡（请先执行 triage）\n`);
          printJson({ outcome: 'error', status: 'error', reasonCode: 'CARD_NOT_FOUND' });
          return 1;
        }
        const res = recordLocalApproval({
          stateStore,
          rootCauseCard: card,
          approvedBy,
          note: String(options.note || ''),
        });
        printJson(res);
        return res.ok ? 0 : 1;
      }

      case 'fix': {
        const repoRoot = resolveRepoRoot(options);
        const stateStore = resolveStateStore(options, repoRoot);
        const ticketId = String(options.ticketId || '');
        if (!ticketId) {
          stderr('Usage: fix --ticket-id <id>\n');
          printJson({ outcome: 'error', status: 'error', reasonCode: 'MISSING_TICKET_ID' });
          return 1;
        }
        let card = stateStore.getCard(ticketId);
        if (!card && options.cardJson) {
          card = JSON.parse(fs.readFileSync(path.resolve(String(options.cardJson)), 'utf8'));
        }
        if (card) {
          const pathCheck = validateCardPathsForRepo(card, repoRoot);
          if (!pathCheck.ok) {
            printJson({
              outcome: 'blocked_gate1',
              status: 'blocked_gate1',
              ticketId: String(card.ticketId || ticketId),
              reasonCode: pathCheck.reasonCode,
              invalidPaths: pathCheck.invalidPaths,
              approved: false,
              autoMerged: false,
            });
            return 2;
          }
        }

        // 直接 CLI 走 GitHub label 审批且显式提供 --repo 时，二次核验打标人仓库权限（本地 approve 文件审批不受影响）
        const existingApproval = stateStore.getApproval(ticketId);
        if (
          options.labelActor &&
          options.repo &&
          existingApproval?.method !== 'cli_local_approval'
        ) {
          const ghToken = String(options.token || env.GITHUB_TOKEN || env.GH_TOKEN || '');
          const perm = ghToken
            ? await fetchGithubCollaboratorPermission({
                repoFullName: String(options.repo),
                username: String(options.labelActor),
                token: ghToken,
                fetchImpl: opts.fetchImpl || fetch,
              })
            : { allowed: false };
          if (!perm.allowed) {
            printJson({
              outcome: 'blocked_gate1',
              status: 'blocked_gate1',
              ticketId: String(card?.ticketId || ticketId),
              reasonCode: 'GATE1_LABEL_ACTOR_NO_REPO_PERMISSION',
              labelPermission: perm.permission || null,
              approved: false,
              autoMerged: false,
            });
            return 2;
          }
        }

        const ticket = stateStore.getTicket(ticketId) || {
          ticketId,
          title: String(options.title || ticketId),
          body: '',
          labels:
            typeof options.labels === 'string'
              ? options.labels.split(',').map((s) => s.trim())
              : [],
        };

        let generators =
          opts.generators ||
          (typeof opts.generateReproductionTests === 'function' &&
          typeof opts.generateFixPatch === 'function'
            ? {
                generateReproductionTests: opts.generateReproductionTests,
                generateFixPatch: opts.generateFixPatch,
              }
            : null);
        if (!generators) {
          const aiClient = resolveDefaultAiClient(env, opts);
          generators = aiClient
            ? createLlmSandboxGenerators({ aiClient })
            : { generateReproductionTests: null, generateFixPatch: null };
        }

        const labels =
          typeof options.labels === 'string'
            ? options.labels
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : Array.isArray(ticket.labels)
              ? ticket.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
              : [];

        const resolvedTicketId = String(card?.ticketId || ticket?.ticketId || ticketId);
        const res = await runDefectSandboxFix({
          ticket: { ...ticket, ticketId: resolvedTicketId },
          rootCauseCard: card,
          repoRoot,
          stateStore,
          labels,
          labelActor: options.labelActor ? String(options.labelActor) : null,
          labelAppliedAt: options.labelAppliedAt || null,
          baseRef: String(options.baseRef || 'HEAD'),
          baseBranch: String(options.baseBranch || 'main'),
          maxRetries: options.maxRetries ? Number(options.maxRetries) : 3,
          allowRemotePr: toBoolean(options.allowRemotePr),
          env,
          generateReproductionTests: generators?.generateReproductionTests || null,
          generateFixPatch: generators?.generateFixPatch || null,
          ...(opts.sandboxOverrides || {}),
        });

        printJson(res);
        if (res.outcome === 'ready_for_manual_pr' || res.outcome === 'pr_created') return 0;
        if (res.outcome === 'blocked_gate1') return 2;
        if (res.outcome === 'fused') return 3;
        return 4;
      }

      case 'status': {
        const repoRoot = resolveRepoRoot(options);
        const stateStore = resolveStateStore(options, repoRoot);
        const ticketId = String(options.ticketId || '');
        const ticket = stateStore.getTicket(ticketId);
        const card = stateStore.getCard(ticketId);
        const approval = stateStore.getApproval(ticketId);
        const gate = card
          ? verifyGate1Approval({ ticketId, rootCauseCard: card, stateStore })
          : { approved: false, reasonCode: 'NO_CARD' };
        printJson({ ticket, card, approval, gate });
        return 0;
      }

      case 'github-context': {
        const repoRoot = resolveRepoRoot(options);
        const stateStore = resolveStateStore(options, repoRoot);
        const repoFullName = String(options.repo || env.GITHUB_REPOSITORY || '');
        const issueNumber = Number(options.issueNumber || options.issue || 0);
        const token = String(options.token || env.GITHUB_TOKEN || env.GH_TOKEN || '');
        if (!repoFullName || !issueNumber || !token) {
          stderr('github-context requires --repo, --issue-number and GITHUB_TOKEN\n');
          printJson({
            outcome: 'error',
            status: 'error',
            reasonCode: 'INVALID_GITHUB_CONTEXT_ARGS',
          });
          return 1;
        }
        const fetchImpl = opts.fetchImpl || fetch;
        const audit = await fetchIssueLabelsAndApprovalAudit({
          repoFullName,
          issueNumber,
          token,
          fetchImpl,
        });
        const card = await fetchLatestRootCauseCardFromIssue({
          repoFullName,
          issueNumber,
          token,
          fetchImpl,
          labelAppliedAt: audit.labelAppliedAt || null,
          expectedTicketId: buildGithubTicketId(repoFullName, issueNumber),
        });
        const pathCheck = card ? validateCardPathsForRepo(card, repoRoot) : null;
        const cardPathOk = Boolean(card && pathCheck?.ok);
        const permissionOk = !audit.labelPermissionDenied;
        const canStoreCard = cardPathOk && permissionOk;
        let storedTicketId = null;
        if (canStoreCard) {
          stateStore.saveCard(card);
          if (!stateStore.getTicket(card.ticketId)) {
            stateStore.saveTicket({
              ticketId: card.ticketId,
              number: issueNumber,
              title: card.title || '',
              body: card.summary || '',
              source: 'github',
              labels: audit.labels,
            });
          }
          storedTicketId = card.ticketId;
        }
        printJson({
          hasCard: canStoreCard,
          recoveredCardRejected: Boolean(card && !canStoreCard),
          reasonCode: !permissionOk
            ? 'GATE1_LABEL_ACTOR_NO_REPO_PERMISSION'
            : card && !cardPathOk
              ? pathCheck.reasonCode
              : null,
          invalidCardPaths: pathCheck?.invalidPaths || [],
          ticketId: storedTicketId,
          rootCauseHash: canStoreCard ? card.rootCauseHash : null,
          cardCreatedAt: canStoreCard ? card.createdAt : null,
          labels: audit.labels,
          hasApprovalLabel: audit.labels.includes('hitl:approved-fix'),
          labelActor: audit.labelActor,
          labelAppliedAt: audit.labelAppliedAt,
          labelPermission: audit.labelPermission || null,
          labelPermissionVerified: Boolean(audit.labelPermissionVerified),
          labelPermissionDenied: Boolean(audit.labelPermissionDenied),
        });
        return canStoreCard ? 0 : 1;
      }

      case 'github-post-card': {
        const repoRoot = resolveRepoRoot(options);
        const stateStore = resolveStateStore(options, repoRoot);
        const ticketId = String(options.ticketId || '');
        const card = ticketId ? stateStore.getCard(ticketId) : null;
        if (!card) {
          stderr('github-post-card: 本地未找到指定工单根因卡\n');
          printJson({ outcome: 'error', status: 'error', reasonCode: 'CARD_NOT_FOUND' });
          return 1;
        }
        const repoFullName = String(options.repo || env.GITHUB_REPOSITORY || '');
        const issueNumber = Number(options.issueNumber || options.issue || 0);
        const token = String(options.token || env.GITHUB_TOKEN || env.GH_TOKEN || '');
        await postRootCauseCardComment({
          repoFullName,
          issueNumber,
          card,
          token,
          fetchImpl: opts.fetchImpl || fetch,
        });
        printJson({ ok: true, posted: true, rootCauseHash: card.rootCauseHash });
        return 0;
      }

      default:
        stderr(
          [
            'Usage: node tools/defect-triage/cli.mjs <command> [options]',
            'Commands: serve | triage | approve | fix | status | github-context | github-post-card',
          ].join('\n') + '\n'
        );
        if (command) {
          printJson({ outcome: 'error', status: 'error', reasonCode: 'UNKNOWN_COMMAND' });
        }
        return command ? 1 : 0;
    }
  } catch (err) {
    stderr(`CLI 执行失败: ${String(err?.message || err)}\n`);
    printJson({
      outcome: 'error',
      status: 'error',
      reasonCode: 'CLI_UNHANDLED_ERROR',
      message: String(err?.message || err).slice(0, 300),
    });
    return 1;
  }
}

const isDirectRun = (() => {
  try {
    return process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (typeof code === 'number') process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`Fatal: ${String(err?.message || err)}\n`);
      process.exitCode = 1;
    }
  );
}
