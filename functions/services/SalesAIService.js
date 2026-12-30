/**
 * 销售端只读 AI 编排服务（物理隔离管理端 AIService / AI_TOOLS / ActionOrchestrator）
 *
 * - 工具集固定为 SALES_TOOLS（6 个只读工具），永不调用 filterAIToolsForUser(AI_TOOLS) 或管理端写动作流；
 * - 身份上下文仅接受 salesAuthMiddleware 校验后的 salesperson（含硬绑 salesperson.id）；
 * - 支持 /stream（runAIStreamEngine + SalesContentGate）与 /chat（callAI + runToolOrchestration）；
 * - 模型多模态协同复用 M4 候选模型判定与 provider-client 出站动态剥离 tools 保护；
 * - 遥测 routeType 使用 'sales_stream' / 'sales_chat'，userId 记录 salesperson.id。
 */
import {
  callAI as defaultCallAI,
  callAIStream as defaultCallAIStream,
} from '../ai/provider-client.js';
import { parseSSEChunk } from '../ai/sse-parser.js';
import { runAIStreamEngine } from '../ai/stream-engine.js';
import { ContentGate as DefaultContentGate } from '../ai/content-gate.js';
import { prepareConversationRequest } from '../ai/conversation-service.js';
import { validateAIRequest } from '../ai/input-validator.js';
import { inferModelSupportsVisionTools } from '../ai/model-policy.js';
import { parseBooleanFlag, parseNumberValue } from '../ai/config-schema.js';
import { createAIRequestContext } from '../ai/request-context.js';
import { createAITelemetryWriter } from '../ai/telemetry-writer.js';
import {
  createAITraceRecord,
  createAISpanRecord,
  createAIUsageDailyRecord,
} from '../ai/telemetry.js';
import { estimateTokensFromBody } from '../ai/token-estimator.js';
import {
  runToolOrchestration,
  DEFAULT_TOOL_CONCURRENCY,
  DEFAULT_TOOL_TIMEOUT_MS,
} from '../ai/tool-orchestrator.js';
import { aiLogger } from '../ai/logger.js';
import { safeWaitUntil } from '../lib/async/wait-until.js';
import { AI_MAX_MESSAGES } from '../lib/hono/schemas/ai.js';
import { SALES_SYSTEM_PROMPT } from '../ai/sales-system-prompt.js';
import { SALES_TOOLS, SALES_TOOL_NAMES, executeSalesAITool } from '../ai/tools/sales.js';
import { resolveVisionToolsCandidateModel } from './ai-request-preparer.js';

const REPO_DEP_KEYS = [
  'productRepo',
  'variantRepo',
  'orderRepo',
  'orderStatsRepo',
  'orderTimelineRepo',
  'storeInventoryService',
  'visualSearchService',
  'logisticsService',
];

class SalesContentGate extends DefaultContentGate {
  constructor(options = {}) {
    super(options);
    this.toolNames = [...SALES_TOOL_NAMES];
  }
}

function normalizePositiveLimit(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return parsed;
}

function buildSalesVisualSystemContent(basePrompt, { visionFirst, visionToolsEnabled }) {
  if (!visionFirst) return basePrompt;
  if (visionToolsEnabled) {
    return `${basePrompt}

<sales_visual_assist_mode>
本轮用户上传了图片且当前模型支持多模态与工具协同：
- 你可以直接观察图片的款式特征（品类、颜色、廓形、材质、风格），同时优先调用 \`salesVisualSearchProducts\` 检索库内相似在售商品（无需重复粘贴图片 base64）。
- 找到候选后用 \`salesGetProductDetail\` 核实尺码与门店现货状态。
- 严禁编造工具未返回的商品 ID、价格或库存数量。
</sales_visual_assist_mode>`.trim();
  }
  return `${basePrompt}

<vision_first_mode>
图像优先：请优先基于图片本身分析款式特征（品类、颜色、廓形、材质与风格）。
当前模型未启用多模态工具协同，请引导用户补充品名、品牌、SPU 或款号关键字，以便你下一轮调用 salesSearchProducts 核实库内商品与零售价格，切勿臆造具体价格与库存。
若模型本身无法识别图片，请以 [IMAGE_UNSUPPORTED] 开头如实告知。
</vision_first_mode>`.trim();
}

function buildSafeSalesStreamError(err) {
  if (err?.code === 'AI_CONFIG_MISSING') {
    return {
      code: 'AI_CONFIG_MISSING',
      type: 'model_error',
      message: 'AI 服务尚未配置，请联系管理员。',
    };
  }
  if (err?.code === 'AI_UPSTREAM_RATE_LIMITED' || err?.status === 429) {
    return {
      code: 'AI_UPSTREAM_RATE_LIMITED',
      type: 'model_error',
      message: 'AI 服务当前繁忙，请稍后重试。',
    };
  }
  if (
    err?.code === 'AI_REDIRECT_BLOCKED' ||
    err?.statusCode === 400 ||
    err?.name === 'BadRequestError'
  ) {
    return {
      code: err?.code || 'AI_CONFIG_INVALID',
      type: 'model_error',
      message: 'AI 服务配置或请求参数无效。',
    };
  }
  return {
    code: err?.code || 'AI_STREAM_ERROR',
    type: 'model_error',
    message: 'AI 助手响应异常，请稍后重试。',
  };
}

async function scheduleTelemetryNonBlocking(c, task, label) {
  const guarded = safeWaitUntil(c, task, label);
  try {
    if (typeof c?.executionCtx?.waitUntil === 'function') return;
  } catch {
    // ignore
  }
  await guarded.catch(() => {});
}

export class SalesAIService {
  constructor(db, deps = {}) {
    this.db = db;
    this.callAI = deps.callAI || defaultCallAI;
    this.callAIStream = deps.callAIStream || defaultCallAIStream;
    this.parseSSEChunk = deps.parseSSEChunk || parseSSEChunk;
    this.executeTool = deps.executeSalesAITool || executeSalesAITool;
    this.telemetryWriterFactory = deps.createTelemetryWriter || createAITelemetryWriter;
    this.repos = {};
    for (const key of REPO_DEP_KEYS) {
      if (deps[key]) this.repos[key] = deps[key];
    }
  }

  #createRequestSetup({ runtimeEnv, salesperson, c, signal, routeType }) {
    const requestContext = createAIRequestContext({
      userId: salesperson.id,
      routeType,
      traceId: c?.get?.('traceId') || undefined,
      signal: signal || c?.req?.raw?.signal,
    });
    const envWithSignal = {
      ...runtimeEnv,
      AI_REQUEST_SIGNAL: requestContext.signal,
    };
    return { requestContext, envWithSignal };
  }

  async #prepareTurn({ body, envWithSignal, requestContext, routeType }) {
    const rawHistory = Array.isArray(body?.messages) ? body.messages : [];
    const clientContext =
      body?.context && typeof body.context === 'object' && !Array.isArray(body.context)
        ? body.context
        : {};
    const todayDate = new Date().toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const activeCandidateModel = resolveVisionToolsCandidateModel(envWithSignal);
    const modelSupportsVisionTools = inferModelSupportsVisionTools(activeCandidateModel);

    const prepared = await prepareConversationRequest({
      history: rawHistory,
      runtimeEnv: envWithSignal,
      channel: routeType,
      visionToolsEnabled: modelSupportsVisionTools,
      basePrompt: SALES_SYSTEM_PROMPT(todayDate, clientContext),
    });

    // 若候选主模型支持多模态协同，首跳允许工具；出站执行层还会按实际命中模型再次动态剥离 tools
    const visionToolsEnabled = prepared.visionFirst && modelSupportsVisionTools;
    const systemContent = buildSalesVisualSystemContent(
      SALES_SYSTEM_PROMPT(todayDate, clientContext),
      { visionFirst: prepared.visionFirst, visionToolsEnabled }
    );
    const messages = [{ role: 'system', content: systemContent }, ...prepared.history];

    const safetyCheck = validateAIRequest({
      history: rawHistory,
      limits: {
        maxMessages: AI_MAX_MESSAGES,
        maxInputLength: Number(envWithSignal.AI_MAX_INPUT_LENGTH || 10000),
        maxImageCount: 4,
        maxImageUrlLength: Number(envWithSignal.AI_MAX_IMAGE_SIZE || 5_000_000),
        enablePromptInjectionCheck: parseBooleanFlag(
          envWithSignal.AI_ENABLE_PROMPT_INJECTION_CHECK,
          true
        ),
        safetyEnforcementEnabled: parseBooleanFlag(
          envWithSignal.AI_ROLLOUT_SAFETY_ENFORCEMENT_ENABLED,
          true
        ),
      },
      userSignals: prepared.telemetry.userSignals,
    });

    const isSafetyDegraded =
      Boolean(safetyCheck.disableTools) || safetyCheck.decision === 'degrade';
    const visionOnlyFallback = prepared.visionFirst && !visionToolsEnabled;
    const tools = isSafetyDegraded || visionOnlyFallback ? [] : SALES_TOOLS;

    return {
      history: prepared.history,
      messages,
      imageUrls: prepared.imageUrls || [],
      visionFirst: prepared.visionFirst,
      visionToolsEnabled,
      visionOnlyFallback,
      isSafetyDegraded,
      safetyCheck,
      tools,
      inputSummary: prepared.telemetry.inputSummary,
      userSignals: prepared.telemetry.userSignals,
      requestContext,
    };
  }

  #buildToolExecutor({ turn, salesperson, dataScope, c, envWithSignal }) {
    return async (name, toolArgs) =>
      this.executeTool(name, toolArgs, {
        salesperson,
        db: this.db,
        env: envWithSignal,
        c,
        dataScope: dataScope || null,
        imageUrls: turn.imageUrls,
        repos: this.repos,
        canViewCost: false,
      });
  }

  async #writeTelemetry({
    c,
    writer,
    requestContext,
    salesperson,
    routeType,
    quotaDecision,
    safetyCheck,
    history,
    extra = {},
  }) {
    const requestId = requestContext.requestId;
    await scheduleTelemetryNonBlocking(
      c,
      () =>
        writer.writeAll({
          trace: createAITraceRecord({
            requestId,
            traceId: requestContext.traceId,
            userId: salesperson.id,
            routeType,
            quotaDecision: quotaDecision?.reason || 'allowed',
            safetyDecision: safetyCheck?.decision || 'allow',
            cancellationReason: requestContext.getAbortReason(),
            ...extra,
          }),
          spans: requestContext.getSpans(),
          usageDaily: createAIUsageDailyRecord({
            userId: salesperson.id,
            requestCount: 1,
            estimatedTokens: estimateTokensFromBody({ messages: history }, '/api/sales/ai'),
          }),
        }),
      `ai-${routeType}-telemetry`
    );
  }

  async #logFailureTelemetry({
    c,
    err,
    requestContext,
    salesperson,
    routeType,
    quotaDecision,
    safetyCheck = null,
    history = [],
    writer,
    selectedModel = null,
    retryCount = 0,
    toolRounds = 0,
  }) {
    try {
      const aborted =
        Boolean(requestContext?.signal?.aborted) ||
        err?.name === 'AbortError' ||
        err?.code === 'AI_REQUEST_ABORTED';
      const finalStatus = aborted ? 'aborted' : 'failed';
      const cancellationReason = requestContext?.getAbortReason?.() || (aborted ? 'aborted' : null);

      requestContext?.addSpan?.(
        createAISpanRecord({
          requestId: requestContext.requestId,
          spanType: aborted ? 'request_aborted' : 'request_error',
          status: finalStatus,
          detail: {
            code: err?.code || null,
            status: err?.status || err?.statusCode || null,
            reason: cancellationReason,
          },
        })
      );

      await this.#writeTelemetry({
        c,
        writer,
        requestContext,
        salesperson,
        routeType,
        quotaDecision,
        safetyCheck,
        history,
        extra: {
          selectedModel,
          retryCount,
          toolRounds,
          cancellationReason,
          finalStatus,
        },
      });
    } catch {
      // 遥测补写自身异常绝不掩盖原始业务异常或中止信号
    }
  }

  async handleStream({
    body,
    runtimeEnv,
    salesperson,
    dataScope = null,
    c,
    quotaDecision = null,
    emit,
    signal = null,
  }) {
    if (!salesperson?.id) {
      throw new Error('salesperson identity required');
    }
    const routeType = 'sales_stream';
    const { requestContext, envWithSignal } = this.#createRequestSetup({
      runtimeEnv,
      salesperson,
      c,
      signal,
      routeType,
    });
    const telemetryWriter = this.telemetryWriterFactory({
      db: this.db,
      enabled:
        parseBooleanFlag(runtimeEnv?.AI_TELEMETRY_ENABLED, true) &&
        parseBooleanFlag(runtimeEnv?.AI_ROLLOUT_OBSERVABILITY_V2_ENABLED, true),
      sampleRate: parseNumberValue(runtimeEnv?.AI_TELEMETRY_SAMPLE_RATE, 1),
      includeTokenUsage: parseBooleanFlag(runtimeEnv?.AI_TELEMETRY_INCLUDE_TOKEN_USAGE, true),
    });

    let turn = null;
    let lastStreamResult = null;
    try {
      turn = await this.#prepareTurn({
        body,
        envWithSignal,
        requestContext,
        routeType,
      });

      if (turn.safetyCheck.decision === 'block') {
        await this.#writeTelemetry({
          c,
          writer: telemetryWriter,
          requestContext,
          salesperson,
          routeType,
          quotaDecision,
          safetyCheck: turn.safetyCheck,
          history: turn.history,
          extra: { finalStatus: 'blocked' },
        });
        return { blocked: true, error: turn.safetyCheck.reason || '输入未通过安全检查' };
      }

      const executeTool = this.#buildToolExecutor({
        turn,
        salesperson,
        dataScope,
        c,
        envWithSignal,
      });
      const tools = turn.tools;
      const maxToolRounds = normalizePositiveLimit(runtimeEnv?.AI_MAX_TOOL_ROUNDS, 3);
      const maxToolsPerRound = normalizePositiveLimit(runtimeEnv?.AI_MAX_TOOLS_PER_ROUND, 8);
      const gateEnabled = parseBooleanFlag(runtimeEnv?.AI_STREAM_GATE_ENABLED, true);
      const strictMode = parseBooleanFlag(runtimeEnv?.AI_STREAM_GATE_STRICT_MODE, false);
      const lookahead = normalizePositiveLimit(runtimeEnv?.AI_STREAM_LOOKAHEAD, 80);
      const suspectWindow = normalizePositiveLimit(
        runtimeEnv?.AI_STREAM_SUSPECT_WINDOW,
        strictMode ? 260 : 220
      );

      const messages = [...turn.messages];
      const streamResult = await this.callAIStream(messages, tools, envWithSignal, {
        requestContext,
      });
      lastStreamResult = streamResult;
      if (streamResult?.switched) {
        await emit({
          type: 'model_switch',
          data: { model: streamResult.model, reason: 'rate_limit' },
        });
      }

      const engineResult = await runAIStreamEngine({
        initialResult: streamResult,
        initialMessages: messages,
        runtimeEnv: envWithSignal,
        tools,
        callAIStream: this.callAIStream,
        parseSSEChunk: this.parseSSEChunk,
        ContentGate: SalesContentGate,
        emit: async (event) => {
          await emit(event);
        },
        executeTool,
        maxToolRounds,
        maxToolsPerRound,
        streamOptions: { gateEnabled, strictMode, lookahead, suspectWindow },
        requestContext,
      });

      const roundTelemetry = engineResult?.roundTelemetry || {};
      await this.#writeTelemetry({
        c,
        writer: telemetryWriter,
        requestContext,
        salesperson,
        routeType,
        quotaDecision,
        safetyCheck: turn.safetyCheck,
        history: turn.history,
        extra: {
          selectedModel: streamResult?.model || null,
          retryCount: Number(streamResult?.retryCount || 0),
          toolRounds: Number(roundTelemetry.rounds || 0),
          finalStatus: 'completed',
        },
      });
      await emit({ type: 'done', data: {} });
      return {};
    } catch (err) {
      const aborted =
        Boolean(requestContext?.signal?.aborted) ||
        err?.name === 'AbortError' ||
        err?.code === 'AI_REQUEST_ABORTED';
      aiLogger.warn('[SalesAI Stream]', {
        event: aborted ? 'sales_stream_aborted' : 'sales_stream_failed',
        error: err?.message || String(err),
      });
      await this.#logFailureTelemetry({
        c,
        err,
        requestContext,
        salesperson,
        routeType,
        quotaDecision,
        safetyCheck: turn?.safetyCheck || null,
        history: turn?.history || body?.messages || [],
        writer: telemetryWriter,
        selectedModel: lastStreamResult?.model || null,
        retryCount: Number(lastStreamResult?.retryCount || 0),
      });
      throw err;
    } finally {
      requestContext?.dispose?.();
    }
  }

  async handleChat({
    body,
    runtimeEnv,
    salesperson,
    dataScope = null,
    c,
    quotaDecision = null,
    signal = null,
  }) {
    if (!salesperson?.id) {
      throw new Error('salesperson identity required');
    }
    const routeType = 'sales_chat';
    const { requestContext, envWithSignal } = this.#createRequestSetup({
      runtimeEnv,
      salesperson,
      c,
      signal,
      routeType,
    });
    const telemetryWriter = this.telemetryWriterFactory({
      db: this.db,
      enabled:
        parseBooleanFlag(runtimeEnv?.AI_TELEMETRY_ENABLED, true) &&
        parseBooleanFlag(runtimeEnv?.AI_ROLLOUT_OBSERVABILITY_V2_ENABLED, true),
      sampleRate: parseNumberValue(runtimeEnv?.AI_TELEMETRY_SAMPLE_RATE, 1),
      includeTokenUsage: parseBooleanFlag(runtimeEnv?.AI_TELEMETRY_INCLUDE_TOKEN_USAGE, true),
    });

    let turn = null;
    let lastResponse = null;
    let retryCountAcc = 0;
    let toolRoundsAcc = 0;
    try {
      turn = await this.#prepareTurn({
        body,
        envWithSignal,
        requestContext,
        routeType,
      });

      if (turn.safetyCheck.decision === 'block') {
        await this.#writeTelemetry({
          c,
          writer: telemetryWriter,
          requestContext,
          salesperson,
          routeType,
          quotaDecision,
          safetyCheck: turn.safetyCheck,
          history: turn.history,
          extra: { finalStatus: 'blocked' },
        });
        return { blocked: true, error: turn.safetyCheck.reason || '输入未通过安全检查' };
      }

      const executeTool = this.#buildToolExecutor({
        turn,
        salesperson,
        dataScope,
        c,
        envWithSignal,
      });
      const tools = turn.tools;
      const maxToolRounds = normalizePositiveLimit(runtimeEnv?.AI_MAX_TOOL_ROUNDS, 3);
      const maxToolsPerRound = normalizePositiveLimit(runtimeEnv?.AI_MAX_TOOLS_PER_ROUND, 8);
      const concurrency = normalizePositiveLimit(
        runtimeEnv?.AI_TOOL_CONCURRENCY,
        DEFAULT_TOOL_CONCURRENCY
      );
      const timeoutMs = normalizePositiveLimit(
        runtimeEnv?.AI_TOOL_TIMEOUT_MS,
        DEFAULT_TOOL_TIMEOUT_MS
      );

      const messages = [...turn.messages];
      let toolRounds = 0;
      let totalRetries = 0;
      let response = await this.callAI(messages, tools, envWithSignal, { requestContext });
      lastResponse = response;
      totalRetries += Number(response?._meta?.retryCount || 0);
      retryCountAcc = totalRetries;
      const selectedModelInitial = response?._meta?.model || null;

      while (
        tools.length > 0 &&
        toolRounds < maxToolRounds &&
        Array.isArray(response?.choices?.[0]?.message?.tool_calls) &&
        response.choices[0].message.tool_calls.length > 0
      ) {
        toolRounds += 1;
        const assistantMessage = response.choices[0].message;
        const roundCalls = assistantMessage.tool_calls.slice(0, maxToolsPerRound);
        messages.push({ ...assistantMessage, tool_calls: roundCalls });

        const orchestrated = await runToolOrchestration({
          toolCalls: roundCalls
            .filter((tc) => tc?.function?.name)
            .map((tc) => {
              let parsedArgs = {};
              try {
                const raw = JSON.parse(String(tc.function.arguments || '{}'));
                parsedArgs = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
              } catch {
                parsedArgs = {};
              }
              return { id: tc.id, name: tc.function.name, arguments: parsedArgs };
            }),
          executeTool: async (name, args) => executeTool(name, args),
          concurrency,
          timeoutMs,
          requestContext,
        });

        for (const result of orchestrated?.results || []) {
          if (!result) continue;
          if (result.status === 'aborted' || result.status === 'skipped') continue;
          messages.push({
            tool_call_id: result.toolCallId,
            role: 'tool',
            name: result.name,
            content:
              result.status === 'success'
                ? JSON.stringify(result.output)
                : JSON.stringify({
                    error: true,
                    status: result.status,
                    message:
                      result.status === 'timeout'
                        ? '工具调用超时，请稍后重试'
                        : '工具执行失败，请稍后重试',
                  }),
          });
        }

        const nextTools = toolRounds < maxToolRounds ? tools : [];
        response = await this.callAI(messages, nextTools, envWithSignal, { requestContext });
        lastResponse = response;
        totalRetries += Number(response?._meta?.retryCount || 0);
        retryCountAcc = totalRetries;
        toolRoundsAcc = toolRounds;
      }

      const finalContent = String(response?.choices?.[0]?.message?.content || '');
      const selectedModel = response?._meta?.model || selectedModelInitial || null;
      await this.#writeTelemetry({
        c,
        writer: telemetryWriter,
        requestContext,
        salesperson,
        routeType,
        quotaDecision,
        safetyCheck: turn.safetyCheck,
        history: turn.history,
        extra: {
          selectedModel,
          retryCount: totalRetries,
          toolRounds,
          finalStatus: 'completed',
        },
      });

      return {
        message: {
          role: 'assistant',
          content: finalContent,
        },
      };
    } catch (err) {
      await this.#logFailureTelemetry({
        c,
        err,
        requestContext,
        salesperson,
        routeType,
        quotaDecision,
        safetyCheck: turn?.safetyCheck || null,
        history: turn?.history || body?.messages || [],
        writer: telemetryWriter,
        selectedModel: lastResponse?._meta?.model || null,
        retryCount: retryCountAcc,
        toolRounds: toolRoundsAcc,
      });
      throw err;
    } finally {
      requestContext?.dispose?.();
    }
  }
}

export function createSalesAIService(db, deps = {}) {
  return new SalesAIService(db, deps);
}

export { buildSafeSalesStreamError };
