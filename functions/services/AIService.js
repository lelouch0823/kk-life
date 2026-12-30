/**
 * AI 聊天核心业务服务
 * 封装 /chat 和 /stream 端点的核心流程，包括统一工具编排、Action 写轨、非阻塞单批遥测与生命周期清理
 * @module services/AIService
 */

import { AI_TOOLS } from '../api/utils/ai-prompts.js';
import { OrderStatsRepository } from '../repositories/OrderStatsRepository.js';
import { SystemStatsRepository } from '../repositories/SystemStatsRepository.js';
import { OrderRepository } from '../repositories/OrderRepository.js';
import { OrderTimelineRepository } from '../repositories/OrderTimelineRepository.js';
import { ProductRepository } from '../repositories/ProductRepository.js';
import { ProductVariantRepository } from '../repositories/ProductVariantRepository.js';
import { CustomerRepository } from '../repositories/CustomerRepository.js';
import { GoodsOverviewRepository } from '../repositories/GoodsOverviewRepository.js';
import { PurchaseOrderRepository } from '../repositories/PurchaseOrderRepository.js';
import { PurchaseOrderService } from './PurchaseOrderService.js';
import { InventoryDashboardRepository } from '../repositories/InventoryDashboardRepository.js';
import { StocktakeService } from './StocktakeService.js';
import { PaymentRepository } from '../repositories/PaymentRepository.js';
import { LogisticsService } from './LogisticsService.js';
import { StoreRepository } from '../repositories/StoreRepository.js';
import { StoreInventoryService } from './StoreInventoryService.js';
import { CategoryRepository } from '../repositories/CategoryRepository.js';
import { PriceRuleRepository } from '../repositories/PriceRuleRepository.js';
import { NotificationRepository } from '../repositories/NotificationRepository.js';
import { SearchRepository } from '../repositories/SearchRepository.js';
import { AuditLogRepository } from '../repositories/AuditLogRepository.js';
import { FileRepository } from '../repositories/FileRepository.js';
import { SpaceRepository } from '../repositories/SpaceRepository.js';
import { AlbumRepository } from '../repositories/AlbumRepository.js';
import { callAIStream, callAI, parseSSEChunk } from '../utils/ai-utils.js';
import { runAIStreamEngine } from '../ai/stream-engine.js';
import { createAIActionService } from '../ai/action-service.js';
import { resolveActionScope } from '../lib/hono/_shared/data-scope.js';
import { scheduleCacheInvalidation } from '../lib/hono/_shared/route-helpers.js';
import { getManageOrderCacheUrls } from './_shared/cache-urls.js';
import { assertSalespersonInRequestScope } from '../lib/hono/routes/manage/orders/authz-helpers.js';
import { safeWaitUntil } from '../lib/async/wait-until.js';
import { aiLogger } from '../ai/logger.js';
import {
  createAIRequestTelemetry,
  createAISpanRecord,
  createAITraceRecord,
  createAIUsageDailyRecord,
} from '../ai/telemetry.js';
import { OrderCreationService } from './OrderCreationService.js';
import { OrderStateTransitionService } from './OrderStateTransitionService.js';
import { ProductCatalogService } from './ProductCatalogService.js';
import { executeToolCalls, createStreamToolExecutor } from './ai-tool-orchestrator.js';
import { prepareAIRequest } from './ai-request-preparer.js';
import {
  parseBooleanFlag,
  logModelUsageTelemetry,
  logInjectionTelemetry,
  estimateUsageTokens,
} from './ai-telemetry-helpers.js';
import { filterAIToolsForUser } from '../utils/ai-tool-executor.js';

function isAbortError(error, requestContext) {
  return (
    Boolean(requestContext?.signal?.aborted) ||
    error?.name === 'AbortError' ||
    error?.code === 'AI_REQUEST_ABORTED'
  );
}

function normalizePositiveLimit(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return parsed;
}

/**
 * 生产 Workers 环境经 safeWaitUntil 非阻塞调度遥测写入，零额外延迟；
 * 无 ExecutionContext（如 Node 单测环境）则等待已兜底的 Promise 以确保断言确定性。
 */
function scheduleNonBlockingTelemetry(c, task, label) {
  const guarded = safeWaitUntil(c, task, label);
  try {
    if (typeof c?.executionCtx?.waitUntil === 'function') {
      return Promise.resolve();
    }
  } catch {
    // Hono c.executionCtx 在无 ExecutionContext 时抛错，回退 await guarded
  }
  return guarded;
}

export class AIService {
  constructor(db, deps = {}) {
    this.db = db;
    this.repos = {
      orderStatsRepo: deps.orderStatsRepo || new OrderStatsRepository(db),
      systemStatsRepo: deps.systemStatsRepo || new SystemStatsRepository(db),
      orderRepo: deps.orderRepo || new OrderRepository(db),
      orderTimelineRepo: deps.orderTimelineRepo || new OrderTimelineRepository(db),
      productRepo: deps.productRepo || new ProductRepository(db),
      variantRepo: deps.variantRepo || new ProductVariantRepository(db),
      customerRepo: deps.customerRepo || new CustomerRepository(db),
      goodsOverviewRepo: deps.goodsOverviewRepo || new GoodsOverviewRepository(db),
      purchaseOrderRepo: deps.purchaseOrderRepo || new PurchaseOrderRepository(db),
      purchaseOrderService: deps.purchaseOrderService || new PurchaseOrderService(db),
      inventoryDashboardRepo: deps.inventoryDashboardRepo || new InventoryDashboardRepository(db),
      stocktakeService: deps.stocktakeService || new StocktakeService(db),
      paymentRepo: deps.paymentRepo || new PaymentRepository(db),
      logisticsService: deps.logisticsService || new LogisticsService(db),
      storeRepo: deps.storeRepo || new StoreRepository(db),
      storeInventoryService: deps.storeInventoryService || new StoreInventoryService(db),
      categoryRepo: deps.categoryRepo || new CategoryRepository(db),
      priceRuleRepo: deps.priceRuleRepo || new PriceRuleRepository(db),
      notificationRepo: deps.notificationRepo || new NotificationRepository(db),
      searchRepo: deps.searchRepo || new SearchRepository(db),
      auditLogRepo: deps.auditLogRepo || new AuditLogRepository(db),
      fileRepo: deps.fileRepo || new FileRepository(db),
      spaceRepo: deps.spaceRepo || new SpaceRepository(db),
      albumRepo: deps.albumRepo || new AlbumRepository(db),
      orderStateTransitionService:
        deps.orderStateTransitionService || new OrderStateTransitionService(db),
      visualSearchService: deps.visualSearchService || null,
    };
  }

  /** @private 尝试处理 action */
  async _tryHandleAction({
    latestUserText,
    clientContext,
    actionSessionId = null,
    user,
    c,
    runtimeEnv,
  }) {
    const orderCreationService = new OrderCreationService(this.db);
    const actionService = createAIActionService();
    return actionService.handleTurn({
      text: latestUserText,
      context: clientContext,
      user,
      actionContext: {
        c,
        env: { ...(c?.env || {}), ...runtimeEnv, DB: this.db },
        user,
        sessionId: actionSessionId,
        createManagedOrder: async (ctx, body, usr, _options) => {
          const scopeCtx =
            typeof ctx?.get === 'function' ? ctx : typeof c?.get === 'function' ? c : null;
          let scopedStoreId = null;
          if (body?.salespersonId) {
            scopedStoreId = await assertSalespersonInRequestScope(
              scopeCtx || {
                get: (k) => (k === 'user' ? usr : null),
                env: { ...runtimeEnv, DB: this.db },
              },
              body.salespersonId
            );
          }
          const orderPayload = scopedStoreId ? { ...body, storeId: scopedStoreId } : body;
          const result = await orderCreationService.createManagedOrder(orderPayload, usr);

          // 订单核心记录已落库：附件归档改为尽力执行（try/catch），严禁归档瞬态失败导致上层误判并触发重复建单
          if (Array.isArray(result?.fileIds) && result.fileIds.length > 0) {
            try {
              await orderCreationService.archiveFiles(
                ctx?.env || c?.env || { ...runtimeEnv, DB: this.db },
                result.fileIds,
                result.orderNo
              );
            } catch (archiveErr) {
              aiLogger.warn('[AI Action]', {
                event: 'order_archive_files_failed',
                orderId: result?.id || null,
                orderNo: result?.orderNo || null,
                message: archiveErr?.message || String(archiveErr),
              });
            }
          }

          if (scopeCtx) {
            try {
              scheduleCacheInvalidation(scopeCtx, getManageOrderCacheUrls(scopeCtx));
            } catch {
              // 忽略无 CacheStorage 场景下的缓存失效异常
            }
          }

          return result;
        },
        createManagedProduct: async (ctx, body, options) => {
          const service = new ProductCatalogService(this.db);
          return service.createProduct(ctx, body, options);
        },
        repos: { ...this.repos },
      },
    });
  }

  /** @private 写入 telemetry 数据 */
  async _writeTelemetry({
    c,
    telemetryWriter,
    requestContext,
    requestId,
    user,
    routeType,
    history,
    quotaDecision,
    extra = {},
  }) {
    await scheduleNonBlockingTelemetry(
      c,
      () =>
        telemetryWriter.writeAll({
          trace: createAITraceRecord({
            requestId,
            traceId: requestContext.traceId,
            userId: user?.id || null,
            routeType,
            quotaDecision: quotaDecision?.reason || 'allowed',
            ...extra,
          }),
          spans: requestContext.getSpans(),
          usageDaily: createAIUsageDailyRecord({
            userId: user?.id || 'anonymous',
            requestCount: 1,
            estimatedTokens: estimateUsageTokens(history),
          }),
        }),
      `ai-${routeType}-telemetry`
    );
  }

  /** @private 记录 action 处理的 telemetry */
  async _logActionHandled({
    c,
    requestId,
    user,
    routeType,
    visionFirst,
    requestContext,
    actionHandle,
    history,
    quotaDecision,
    safetyDecision,
    telemetryWriter,
  }) {
    aiLogger.info(
      '[AI RequestTelemetry]',
      createAIRequestTelemetry({
        requestId,
        userId: user?.id || null,
        sessionId: actionHandle.actionResult?.payload?.sessionId || null,
        routeType,
        visionFirst,
        retryCount: 0,
        cancellationReason: requestContext.getAbortReason(),
        actionKind: actionHandle.actionResult?.kind || null,
        entityType: actionHandle.actionResult?.payload?.entityType || null,
        finalStatus: 'action_handled',
      })
    );
    await this._writeTelemetry({
      c,
      telemetryWriter,
      requestContext,
      requestId,
      user,
      routeType,
      history,
      quotaDecision,
      extra: {
        safetyDecision: safetyDecision || 'allow',
        finalStatus: 'action_handled',
      },
    });
  }

  /** @private 记录失败或中止的 telemetry */
  async _logFailureTelemetry({
    c,
    err,
    requestId,
    user,
    routeType,
    visionFirst,
    requestContext,
    history,
    quotaDecision,
    safetyDecision,
    telemetryWriter,
    selectedModel = null,
    retryCount = 0,
    toolRounds = 0,
  }) {
    const aborted = isAbortError(err, requestContext);
    const finalStatus = aborted ? 'aborted' : 'failed';
    const cancellationReason =
      requestContext.getAbortReason() || (aborted ? err?.reason || 'aborted' : null);

    requestContext.addSpan(
      createAISpanRecord({
        requestId,
        spanType: aborted ? 'request_aborted' : 'request_error',
        status: finalStatus,
        detail: {
          code: err?.code || null,
          status: err?.status || null,
          reason: cancellationReason,
        },
      })
    );

    aiLogger.info(
      '[AI RequestTelemetry]',
      createAIRequestTelemetry({
        requestId,
        userId: user?.id || null,
        routeType,
        visionFirst,
        selectedModel,
        retryCount,
        toolRounds,
        cancellationReason,
        finalStatus,
      })
    );

    await this._writeTelemetry({
      c,
      telemetryWriter,
      requestContext,
      requestId,
      user,
      routeType,
      history,
      quotaDecision,
      extra: {
        selectedModel,
        retryCount,
        toolRounds,
        safetyDecision: safetyDecision || 'allow',
        cancellationReason,
        finalStatus,
      },
    });
  }

  /**
   * 处理非流式聊天请求
   * @param {Object} params - 请求参数
   * @returns {Promise<Object>} 响应结果
   */
  async handleChat({ body, runtimeEnv, user, c, quotaDecision }) {
    const ctx = await prepareAIRequest({
      body,
      runtimeEnv,
      user,
      c,
      routeType: 'chat',
      db: this.db,
    });
    const {
      history,
      actionSessionId,
      requestContext,
      telemetryWriter,
      envWithSignal,
      visionFirst,
      messages,
      inputSummary,
      userSignals,
      requestId,
      safetyCheck,
    } = ctx;

    try {
      logInjectionTelemetry('chat.user_input', userSignals);
      aiLogger.info('[AI Chat][InputModalities]', inputSummary);
      requestContext.addSpan(
        createAISpanRecord({
          requestId,
          spanType: 'request_start',
          status: 'started',
          detail: { routeType: 'chat' },
        })
      );

      if (safetyCheck.decision === 'block') {
        await this._writeTelemetry({
          c,
          telemetryWriter,
          requestContext,
          requestId,
          user,
          routeType: 'chat',
          history,
          quotaDecision,
          extra: {
            safetyDecision: safetyCheck.decision,
            finalStatus: 'blocked',
          },
        });
        return { blocked: true, error: safetyCheck.reason };
      }

      // 尝试处理 action（提示词注入降级态严禁触发或确认任何有状态写操作）
      const isSafetyDegraded =
        Boolean(safetyCheck.disableTools) || safetyCheck.decision === 'degrade';
      const actionHandle = isSafetyDegraded
        ? { handled: false }
        : await this._tryHandleAction({
            latestUserText: ctx.latestUserText,
            clientContext: ctx.clientContext,
            actionSessionId,
            user,
            c,
            runtimeEnv,
          });
      if (actionHandle.handled) {
        await this._logActionHandled({
          c,
          requestId,
          user,
          routeType: 'chat',
          visionFirst,
          requestContext,
          actionHandle,
          history,
          quotaDecision,
          safetyDecision: safetyCheck.decision,
          telemetryWriter,
        });
        return {
          actionHandled: true,
          message: {
            role: 'assistant',
            content:
              actionHandle.actionResult.payload?.successMessage || actionHandle.actionResult.kind,
            action: actionHandle.actionResult,
          },
        };
      }

      // 常规 AI 调用（支持 vision + tools 模型在发图时继续调用工具；不支持该能力的模型优雅回退纯视觉描述）
      const visionOnlyFallback = visionFirst && !ctx.visionToolsEnabled;
      const isSafetyDegradedForTools =
        Boolean(safetyCheck.disableTools) || safetyCheck.decision === 'degrade';
      const tools =
        visionOnlyFallback || isSafetyDegradedForTools
          ? []
          : Array.isArray(ctx.availableTools)
            ? ctx.availableTools
            : await filterAIToolsForUser(AI_TOOLS, user);
      const allowedToolNames = new Set(tools.map((t) => t?.function?.name).filter(Boolean));
      const resolveToolActionScope = (action) => resolveActionScope(user, action);
      const maxToolRounds = normalizePositiveLimit(runtimeEnv.AI_MAX_TOOL_ROUNDS, 3);
      const maxToolsPerRound = normalizePositiveLimit(runtimeEnv.AI_MAX_TOOLS_PER_ROUND, 8);
      const proposalState = { claimed: false, sessionId: null };
      const runtimeEnvForTools = { ...(c?.env || {}), ...envWithSignal, DB: this.db };
      const toolRuntimeContext = {
        ...this.repos,
        db: this.db,
        c,
        env: runtimeEnvForTools,
        authzUser: user,
        proposalState,
        imageUrls: ctx.imageUrls || [],
        authzContext: {
          user,
          c,
          env: runtimeEnvForTools,
          clientContext: ctx.clientContext || {},
          proposalState,
          imageUrls: ctx.imageUrls || [],
          disableTools: isSafetyDegradedForTools,
          resolveActionScope: resolveToolActionScope,
          allowedToolNames,
        },
      };

      let response = null;
      let totalRetries = 0;
      let toolRounds = 0;
      const executedToolNameSet = new Set();
      let pendingProposal = null;

      try {
        response = await callAI(messages, tools, envWithSignal);
        totalRetries += Number(response?._meta?.retryCount || 0);
        requestContext.addSpan(
          createAISpanRecord({
            requestId,
            spanType: 'provider_call',
            status: 'completed',
            detail: { phase: 'initial', model: response?._meta?.model || null },
          })
        );
        logModelUsageTelemetry('Chat', {
          runtimeEnv: envWithSignal,
          selectedModel: response?._meta?.model,
          switched: response?._meta?.switched,
          visionFirst,
          toolsEnabled: !visionOnlyFallback && tools.length > 0,
          phase: 'initial',
        });

        // 多轮工具调用循环（与 /stream 共用统一 tool-orchestrator 并发度/超时/中断控制）
        while (
          tools.length > 0 &&
          toolRounds < maxToolRounds &&
          Array.isArray(response?.choices?.[0]?.message?.tool_calls) &&
          response.choices[0].message.tool_calls.length > 0
        ) {
          toolRounds += 1;
          const assistantMessage = response.choices[0].message;
          const roundCalls = assistantMessage.tool_calls.slice(0, maxToolsPerRound);
          messages.push({
            ...assistantMessage,
            tool_calls: roundCalls,
          });
          const orchestrated = await executeToolCalls(messages, roundCalls, toolRuntimeContext, {
            runtimeEnv: envWithSignal,
            requestContext,
          });
          for (const toolName of orchestrated?.executedToolNames || []) {
            executedToolNameSet.add(toolName);
          }
          if (!pendingProposal && Array.isArray(orchestrated?.results)) {
            for (const item of orchestrated.results) {
              if (item?.status === 'success' && item?.output?.__aiActionProposal) {
                pendingProposal = {
                  kind: item.output.kind,
                  payload: item.output.payload || {},
                };
                break;
              }
            }
          }
          requestContext.addSpan(
            createAISpanRecord({
              requestId,
              spanType: 'tool_round',
              status: 'completed',
              detail: { round: toolRounds, toolCount: roundCalls.length },
            })
          );

          const nextTools = toolRounds < maxToolRounds ? tools : [];
          response = await callAI(messages, nextTools, envWithSignal);
          totalRetries += Number(response?._meta?.retryCount || 0);
          requestContext.addSpan(
            createAISpanRecord({
              requestId,
              spanType: 'provider_call',
              status: 'completed',
              detail: { phase: `post_tool_${toolRounds}`, model: response?._meta?.model || null },
            })
          );
          logModelUsageTelemetry('Chat', {
            runtimeEnv: envWithSignal,
            selectedModel: response?._meta?.model,
            switched: response?._meta?.switched,
            visionFirst,
            toolsEnabled: nextTools.length > 0,
            phase: 'post_tool',
          });
        }
      } catch (err) {
        await this._logFailureTelemetry({
          c,
          err,
          requestId,
          user,
          routeType: 'chat',
          visionFirst,
          requestContext,
          history,
          quotaDecision,
          safetyDecision: safetyCheck.decision,
          telemetryWriter,
          selectedModel: response?._meta?.model || null,
          retryCount: totalRetries,
          toolRounds,
        });
        throw err;
      }

      const executedToolNames = Array.from(executedToolNameSet);
      aiLogger.info(
        '[AI RequestTelemetry]',
        createAIRequestTelemetry({
          requestId,
          userId: user?.id || null,
          routeType: 'chat',
          visionFirst,
          selectedModel: response?._meta?.model || null,
          modelSwitched: Boolean(response?._meta?.switched),
          retryCount: totalRetries,
          toolRounds,
          executedTools: executedToolNames,
          cancellationReason: requestContext.getAbortReason(),
          finalStatus: 'completed',
        })
      );
      await this._writeTelemetry({
        c,
        telemetryWriter,
        requestContext,
        requestId,
        user,
        routeType: 'chat',
        history,
        quotaDecision,
        extra: {
          selectedModel: response?._meta?.model || null,
          retryCount: totalRetries,
          toolRounds,
          safetyDecision: safetyCheck.decision,
          cancellationReason: requestContext.getAbortReason(),
          finalStatus: 'completed',
        },
      });
      const finalMessage = response?.choices?.[0]?.message || { role: 'assistant', content: '' };
      if (pendingProposal) {
        return {
          message: {
            ...finalMessage,
            action: { kind: pendingProposal.kind, payload: pendingProposal.payload },
          },
        };
      }
      return { message: finalMessage };
    } finally {
      requestContext?.dispose?.();
    }
  }

  /**
   * 处理流式聊天请求
   * @param {Object} params - 请求参数
   * @returns {Promise<Object>}
   */
  async handleStream({ body, runtimeEnv, user, c, quotaDecision, emit, signal = null }) {
    const ctx = await prepareAIRequest({
      body,
      runtimeEnv,
      user,
      c,
      routeType: 'stream',
      db: this.db,
      signal,
    });
    const {
      history,
      actionSessionId,
      requestContext,
      telemetryWriter,
      envWithSignal,
      visionFirst,
      inputSummary,
      userSignals,
      requestId,
      safetyCheck,
    } = ctx;

    try {
      logInjectionTelemetry('stream.user_input', userSignals);
      aiLogger.info('[AI Stream][InputModalities]', inputSummary);
      requestContext.addSpan(
        createAISpanRecord({
          requestId,
          spanType: 'request_start',
          status: 'started',
          detail: { routeType: 'stream' },
        })
      );

      if (safetyCheck.decision === 'block') {
        await this._writeTelemetry({
          c,
          telemetryWriter,
          requestContext,
          requestId,
          user,
          routeType: 'stream',
          history,
          quotaDecision,
          extra: {
            safetyDecision: safetyCheck.decision,
            finalStatus: 'blocked',
          },
        });
        return { blocked: true, error: safetyCheck.reason };
      }

      // 尝试处理 action（提示词注入降级态严禁触发或确认任何有状态写操作）
      const isSafetyDegraded =
        Boolean(safetyCheck.disableTools) || safetyCheck.decision === 'degrade';
      const actionHandle = isSafetyDegraded
        ? { handled: false }
        : await this._tryHandleAction({
            latestUserText: ctx.latestUserText,
            clientContext: ctx.clientContext,
            actionSessionId,
            user,
            c,
            runtimeEnv,
          });
      if (actionHandle.handled) {
        await this._logActionHandled({
          c,
          requestId,
          user,
          routeType: 'stream',
          visionFirst,
          requestContext,
          actionHandle,
          history,
          quotaDecision,
          safetyDecision: safetyCheck.decision,
          telemetryWriter,
        });
        if (actionHandle.event?.type) {
          await emit({ type: actionHandle.event.type, data: actionHandle.event.data || {} });
        }
        if (actionHandle.refreshEvent) {
          await emit({
            type: actionHandle.refreshEvent.type,
            data: actionHandle.refreshEvent.data || {},
          });
        }
        await emit({ type: 'done', data: {} });
        return { actionHandled: true };
      }

      // 常规流式调用
      const visionOnlyFallback = visionFirst && !ctx.visionToolsEnabled;
      const isSafetyDegradedForTools =
        Boolean(safetyCheck.disableTools) || safetyCheck.decision === 'degrade';
      const tools =
        visionOnlyFallback || isSafetyDegradedForTools
          ? []
          : Array.isArray(ctx.availableTools)
            ? ctx.availableTools
            : await filterAIToolsForUser(AI_TOOLS, user);
      const allowedToolNames = new Set(tools.map((t) => t?.function?.name).filter(Boolean));
      const resolveToolActionScope = (action) => resolveActionScope(user, action);
      const proposalState = { claimed: false, sessionId: null };
      const runtimeEnvForTools = { ...(c?.env || {}), ...envWithSignal, DB: this.db };
      const executeTool = createStreamToolExecutor({
        ...this.repos,
        db: this.db,
        c,
        env: runtimeEnvForTools,
        proposalState,
        imageUrls: ctx.imageUrls || [],
        authzUser: user,
        authzContext: {
          user,
          c,
          env: runtimeEnvForTools,
          clientContext: ctx.clientContext || {},
          proposalState,
          imageUrls: ctx.imageUrls || [],
          disableTools: isSafetyDegradedForTools,
          resolveActionScope: resolveToolActionScope,
          allowedToolNames,
        },
      });
      const messages = [...ctx.messages];

      let streamResult = null;
      let engineResult = null;

      try {
        streamResult = await callAIStream(messages, tools, envWithSignal);
        requestContext.addSpan(
          createAISpanRecord({
            requestId,
            spanType: 'provider_call',
            status: 'completed',
            detail: {
              phase: 'initial',
              model: streamResult.model || null,
              retryCount: streamResult.retryCount || 0,
            },
          })
        );
        logModelUsageTelemetry('Stream', {
          runtimeEnv: envWithSignal,
          selectedModel: streamResult.model,
          switched: streamResult.switched,
          visionFirst,
          toolsEnabled: !visionOnlyFallback && tools.length > 0,
          phase: 'initial',
        });

        const gateEnabled = parseBooleanFlag(runtimeEnv.AI_STREAM_GATE_ENABLED, true);
        const strictMode = parseBooleanFlag(runtimeEnv.AI_STREAM_GATE_STRICT_MODE, false);
        const lookahead = normalizePositiveLimit(runtimeEnv.AI_STREAM_LOOKAHEAD, 80);
        const suspectWindow = normalizePositiveLimit(
          runtimeEnv.AI_STREAM_SUSPECT_WINDOW,
          strictMode ? 260 : 220
        );
        engineResult = await runAIStreamEngine({
          initialResult: streamResult,
          initialMessages: messages,
          runtimeEnv: envWithSignal,
          tools,
          callAIStream,
          parseSSEChunk,
          emit: async (event) => {
            await emit(event);
          },
          executeTool,
          maxToolRounds: normalizePositiveLimit(runtimeEnv.AI_MAX_TOOL_ROUNDS, 3),
          maxToolsPerRound: normalizePositiveLimit(runtimeEnv.AI_MAX_TOOLS_PER_ROUND, 8),
          streamOptions: { gateEnabled, strictMode, lookahead, suspectWindow },
          requestContext,
        });

        const { initialParsed } = engineResult;
        const { toolCalls } = initialParsed;
        const roundTelemetry = engineResult.roundTelemetry;

        if (gateEnabled) {
          const gateStats = initialParsed.gateStats || {};
          aiLogger.info('[AI Stream][GateTelemetry]', {
            blockedEvents: gateStats.blockedEvents || 0,
            blockedChars: gateStats.blockedChars || 0,
            recoveredEvents: gateStats.recoveredEvents || 0,
            recoveredChars: gateStats.recoveredChars || 0,
            suspectTransitions: gateStats.suspectTransitions || 0,
            toolRounds: roundTelemetry.rounds || 0,
            executedTools: roundTelemetry.executedTools || 0,
            suspectedFalsePositive:
              gateStats.blockedEvents > 0 &&
              toolCalls.length === 0 &&
              roundTelemetry.executedTools === 0,
          });
        }

        const realExecutedTools = Array.isArray(roundTelemetry.executedToolNames)
          ? roundTelemetry.executedToolNames
          : [];
        aiLogger.info(
          '[AI RequestTelemetry]',
          createAIRequestTelemetry({
            requestId,
            userId: user?.id || null,
            routeType: 'stream',
            visionFirst,
            selectedModel: streamResult.model || null,
            modelSwitched: Boolean(streamResult.switched),
            retryCount: Number(streamResult.retryCount || 0),
            toolRounds: roundTelemetry.rounds || 0,
            executedTools: realExecutedTools,
            cancellationReason: requestContext.getAbortReason(),
            finalStatus: 'completed',
          })
        );
        await this._writeTelemetry({
          c,
          telemetryWriter,
          requestContext,
          requestId,
          user,
          routeType: 'stream',
          history,
          quotaDecision,
          extra: {
            selectedModel: streamResult.model || null,
            retryCount: Number(streamResult.retryCount || 0),
            toolRounds: roundTelemetry.rounds || 0,
            safetyDecision: safetyCheck.decision,
            cancellationReason: requestContext.getAbortReason(),
            finalStatus: 'completed',
          },
        });
        await emit({ type: 'done', data: {} });
        return {};
      } catch (err) {
        await this._logFailureTelemetry({
          c,
          err,
          requestId,
          user,
          routeType: 'stream',
          visionFirst,
          requestContext,
          history,
          quotaDecision,
          safetyDecision: safetyCheck.decision,
          telemetryWriter,
          selectedModel: streamResult?.model || null,
          retryCount: Number(streamResult?.retryCount || 0),
          toolRounds: Number(engineResult?.roundTelemetry?.rounds || 0),
        });
        throw err;
      }
    } finally {
      requestContext?.dispose?.();
    }
  }
}

export function createAIService(db, deps = {}) {
  return new AIService(db, deps);
}
