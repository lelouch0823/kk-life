/**
 * 销售端订单查询与命令状态机（SOTA 分离查询态/变更态 + 幂等指纹轮换 + 异常兜底）
 *
 * - 修复原版缺少 try/catch 导致 action 抛错时永久卡死 LOADING；
 * - 修复原版仅识别 Array.isArray(data) 导致 { orders: [...] } 结构被误判为 EMPTY；
 * - 内置 createIdempotencyKeyTracker()：同载荷超时/5xx 失败重试复用同键；载荷修改或 4xx 业务拒单自动轮换新键，根治 409 锁死；
 * - 支持查询类操作（loadOrders / loadDetail）AbortController 取消过时在途请求，且与写命令（createOrder / comment）互不踩踏状态。
 *
 * @module composables/sales/useSalesOrderStateMachine
 */
import { computed, getCurrentScope, onScopeDispose, ref } from 'vue';
import { isAbortError } from '@/utils/app-error';
import { createIdempotencyKeyTracker } from '@/utils/idempotency';

const STATES = {
  IDLE: 'idle',
  LOADING: 'loading',
  READY: 'ready',
  EMPTY: 'empty',
  ERROR: 'error',
  RECOVERING: 'recovering',
} as const;

export type StateValue = (typeof STATES)[keyof typeof STATES];

/** 状态机结果接口 */
export interface StateMachineResult<T = unknown> {
  ok: boolean;
  data: T | null;
  error: string | null;
  status?: number;
  aborted?: boolean;
  idempotencyKey?: string;
}

export interface ActionRuntimeContext {
  signal?: AbortSignal;
  idempotencyKey?: string;
}

/** 状态机动作接口 */
export interface StateMachineActions {
  loadOrders?: (
    payload?: unknown,
    context?: ActionRuntimeContext
  ) => Promise<StateMachineResult | undefined>;
  createOrder?: (
    payload?: unknown,
    context?: ActionRuntimeContext
  ) => Promise<StateMachineResult | undefined>;
  loadDetail?: (
    payload?: unknown,
    context?: ActionRuntimeContext
  ) => Promise<StateMachineResult | undefined>;
  comment?: (
    payload?: unknown,
    context?: ActionRuntimeContext
  ) => Promise<StateMachineResult | undefined>;
}

interface RawResult {
  ok?: boolean;
  data?: unknown;
  error?: string | null;
  status?: number;
  aborted?: boolean;
  [key: string]: unknown;
}

const normalizeResult = (result: unknown): StateMachineResult => {
  if (!result || typeof result !== 'object') {
    return { ok: false, data: null, error: 'Invalid result' };
  }
  const raw = result as RawResult;
  return {
    ok: Boolean(raw.ok),
    data: raw.data ?? null,
    error: raw.error || null,
    ...(typeof raw.status === 'number' ? { status: raw.status } : {}),
    ...(raw.aborted ? { aborted: true } : {}),
  };
};

function extractOrdersArray(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object' && 'orders' in data) {
    const nested = (data as { orders?: unknown }).orders;
    if (Array.isArray(nested)) return nested;
  }
  return [];
}

export function useSalesOrderStateMachine(actions: StateMachineActions = {}) {
  const state = ref<StateValue>(STATES.IDLE);
  const error = ref<string | null>(null);
  const detailState = ref<StateValue>(STATES.IDLE);
  const detailError = ref<string | null>(null);
  const mutationState = ref<StateValue>(STATES.IDLE);
  const mutationError = ref<string | null>(null);
  const isSubmitting = computed(() => mutationState.value === STATES.RECOVERING);

  const createOrderKeyTracker = createIdempotencyKeyTracker();

  let listQueryRequestId = 0;
  let detailQueryRequestId = 0;
  let mutationRequestId = 0;
  let activeListController: AbortController | null = null;
  let activeDetailController: AbortController | null = null;
  let lastQueryPayload: unknown;
  let lastDetailPayload: unknown;

  const abortActiveListQuery = (): void => {
    if (activeListController) {
      activeListController.abort();
      activeListController = null;
    }
  };

  const abortActiveDetailQuery = (): void => {
    if (activeDetailController) {
      activeDetailController.abort();
      activeDetailController = null;
    }
  };

  const abortActiveQuery = (): void => {
    abortActiveListQuery();
    abortActiveDetailQuery();
  };

  const resetCreateIdempotencyKey = (): void => {
    createOrderKeyTracker.reset();
  };

  const runListQueryTransition = async (
    actionRunner: (context: ActionRuntimeContext) => Promise<StateMachineResult | undefined>
  ): Promise<StateMachineResult> => {
    abortActiveListQuery();
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    activeListController = controller;
    const requestId = ++listQueryRequestId;

    state.value = STATES.LOADING;
    error.value = null;

    let result: StateMachineResult;
    try {
      const raw = await actionRunner({ ...(controller ? { signal: controller.signal } : {}) });
      result = normalizeResult(raw);
    } catch (err: unknown) {
      if (isAbortError(err)) {
        result = { ok: false, data: null, error: null, aborted: true };
      } else {
        const message = err instanceof Error ? err.message : 'Operation failed';
        const status =
          typeof err === 'object' && err !== null && 'status' in err
            ? Number((err as { status?: unknown }).status) || 0
            : 0;
        result = { ok: false, data: null, error: message, ...(status ? { status } : {}) };
      }
    } finally {
      if (activeListController === controller) {
        activeListController = null;
      }
    }

    if (requestId !== listQueryRequestId || result.aborted) {
      return result;
    }

    if (!result.ok) {
      state.value = STATES.ERROR;
      error.value = result.error || 'Operation failed';
      return result;
    }

    const orders = extractOrdersArray(result.data);
    state.value = orders.length > 0 ? STATES.READY : STATES.EMPTY;
    return result;
  };

  const runDetailQueryTransition = async (
    actionRunner: (context: ActionRuntimeContext) => Promise<StateMachineResult | undefined>
  ): Promise<StateMachineResult> => {
    abortActiveDetailQuery();
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    activeDetailController = controller;
    const requestId = ++detailQueryRequestId;

    detailState.value = STATES.LOADING;
    detailError.value = null;

    let result: StateMachineResult;
    try {
      const raw = await actionRunner({ ...(controller ? { signal: controller.signal } : {}) });
      result = normalizeResult(raw);
    } catch (err: unknown) {
      if (isAbortError(err)) {
        result = { ok: false, data: null, error: null, aborted: true };
      } else {
        const message = err instanceof Error ? err.message : 'Operation failed';
        const status =
          typeof err === 'object' && err !== null && 'status' in err
            ? Number((err as { status?: unknown }).status) || 0
            : 0;
        result = { ok: false, data: null, error: message, ...(status ? { status } : {}) };
      }
    } finally {
      if (activeDetailController === controller) {
        activeDetailController = null;
      }
    }

    if (requestId !== detailQueryRequestId || result.aborted) {
      return result;
    }

    if (!result.ok) {
      detailState.value = STATES.ERROR;
      detailError.value = result.error || 'Operation failed';
      return result;
    }

    detailState.value = STATES.READY;
    return result;
  };

  const runMutationTransition = async (
    actionName: 'createOrder' | 'comment',
    actionRunner: (context: ActionRuntimeContext) => Promise<StateMachineResult | undefined>,
    idempotencyKey?: string
  ): Promise<StateMachineResult> => {
    const requestId = ++mutationRequestId;
    mutationState.value = STATES.RECOVERING;
    mutationError.value = null;

    let result: StateMachineResult;
    try {
      const raw = await actionRunner({
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      result = normalizeResult(raw);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Operation failed';
      const status =
        typeof err === 'object' && err !== null && 'status' in err
          ? Number((err as { status?: unknown }).status) || 0
          : 0;
      result = { ok: false, data: null, error: message, ...(status ? { status } : {}) };
    }

    if (idempotencyKey) {
      result.idempotencyKey = idempotencyKey;
    }

    // 幂等键生命周期：成功或明确 4xx 确定态拒单（排除 408 请求超时与 429 限流）时立即轮换/清空，
    // 网络错误、408、429 或 5xx 保留原键允许同键安全重放
    if (actionName === 'createOrder') {
      const status = Number(result.status || 0);
      const isDefinite4xx = status >= 400 && status < 500 && status !== 408 && status !== 429;
      if (result.ok || isDefinite4xx) {
        createOrderKeyTracker.reset();
      }
    }

    if (requestId !== mutationRequestId) {
      return result;
    }

    if (!result.ok) {
      mutationState.value = STATES.ERROR;
      mutationError.value = result.error || 'Operation failed';
      return result;
    }

    mutationState.value = STATES.READY;
    return result;
  };

  const loadOrders = (payload?: unknown): Promise<StateMachineResult> => {
    lastQueryPayload = payload;
    return runListQueryTransition((ctx) =>
      actions.loadOrders ? actions.loadOrders(payload, ctx) : Promise.resolve(undefined)
    );
  };

  const loadDetail = (payload?: unknown): Promise<StateMachineResult> => {
    lastDetailPayload = payload;
    return runDetailQueryTransition((ctx) =>
      actions.loadDetail ? actions.loadDetail(payload, ctx) : Promise.resolve(undefined)
    );
  };

  const createOrder = (
    payload?: unknown,
    options: { idempotencyKey?: string } = {}
  ): Promise<StateMachineResult> => {
    const resolvedKey = createOrderKeyTracker.resolve(payload ?? {}, options.idempotencyKey);
    return runMutationTransition(
      'createOrder',
      (ctx) =>
        actions.createOrder ? actions.createOrder(payload, ctx) : Promise.resolve(undefined),
      resolvedKey
    );
  };

  const comment = (payload?: unknown): Promise<StateMachineResult> =>
    runMutationTransition('comment', (ctx) =>
      actions.comment ? actions.comment(payload, ctx) : Promise.resolve(undefined)
    );

  const retry = (targetAction: string = 'loadOrders', payload?: unknown): Promise<StateMachineResult> => {
    if (targetAction === 'createOrder') return createOrder(payload);
    if (targetAction === 'loadDetail') return loadDetail(payload ?? lastDetailPayload);
    if (targetAction === 'comment') return comment(payload);
    return loadOrders(payload ?? lastQueryPayload);
  };

  const dispose = (): void => {
    abortActiveQuery();
    createOrderKeyTracker.reset();
  };

  if (getCurrentScope()) {
    onScopeDispose(dispose);
  }

  return {
    state,
    error,
    detailState,
    detailError,
    mutationState,
    mutationError,
    isSubmitting,
    states: STATES,
    loadOrders,
    createOrder,
    loadDetail,
    comment,
    retry,
    resetCreateIdempotencyKey,
    abortActiveListQuery,
    abortActiveDetailQuery,
    abortActiveQuery,
  };
}
