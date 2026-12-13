import { ref, type Ref } from 'vue';
import {
  createIdempotencyKey,
  createIdempotencyKeyTracker,
  type IdempotencyKeyTracker,
} from '@/utils/idempotency';
import { extractErrorMessage, type AddToastFn } from '@/utils/api-helpers';
import { isAbortError, isAppError } from '@/utils/app-error';
import { useAppRefreshBus, type RefreshDomain } from '@/composables/useAppRefreshBus';

export interface DomainCommandRunContext<TPayload> {
  payload: TPayload;
  idempotencyKey: string;
  expectedUpdatedAt: number | string | null;
}

export interface DomainCommandExecuteOptions<TPayload, TResult> {
  /** 显式传入的幂等键（不传则由追踪器按 payload 指纹自动生成/复用） */
  idempotencyKey?: string;
  /** 覆盖本次使用的幂等指纹载荷 */
  idempotencyScope?: unknown;
  /** 覆盖本次使用的乐观锁快照值 */
  expectedUpdatedAt?: number | string | null;
  /** 覆盖本次成功提示 */
  successMessage?: string;
  /** 覆盖本次失败兜底提示 */
  errorFallback?: string;
  /** 覆盖本次刷新领域 */
  refreshDomains?: RefreshDomain | RefreshDomain[];
  /** 附带给 publishDomainRefresh 的元信息 */
  refreshDetail?: Record<string, unknown>;
  /** 本次成功回调 */
  onSuccess?: (result: TResult, ctx: DomainCommandRunContext<TPayload>) => void | Promise<void>;
  /** 本次失败回调 */
  onError?: (error: unknown, message: string) => void;
}

export interface UseDomainCommandOptions<TPayload, TResult> {
  /** 命令唯一标识（纳入幂等指纹作用域，避免不同命令同载荷撞键） */
  name: string;
  /** 执行函数，接收载荷、幂等键与打开时的乐观锁快照 */
  run: (ctx: DomainCommandRunContext<TPayload>) => Promise<TResult>;
  /** 自定义幂等键生成器（默认 createIdempotencyKey） */
  createKey?: () => string;
  /** 是否在成功时自动发布领域刷新事件 */
  refreshDomains?: RefreshDomain | RefreshDomain[];
  /** Toast 通知函数（可选，传入后自动弹成功/失败提示） */
  addToast?: AddToastFn;
  /** 默认成功提示 */
  successMessage?: string;
  /** 默认错误兜底提示 */
  errorFallback?: string;
  /** 自定义判定结果是否视为业务成功（默认：非 false 且非 null/undefined 以外的返回，或显式回调判定） */
  isSuccessResult?: (result: TResult) => boolean;
}

export interface DomainCommandResult<TResult> {
  ok: boolean;
  data?: TResult;
  error?: unknown;
  errorMessage?: string;
  skipped?: boolean;
}

/**
 * 判断错误是否为服务端已明确拒绝的 4xx 确定态：
 * - 确定态 4xx（非 408 请求超时、非 429 限流）意味着服务端校验/业务拒绝并已完成回滚，
 *   此时应轮换新 Idempotency-Key，避免后续同参重试命中后端 command_idempotency 的 failedReplay 永久锁死；
 * - 网络异常、TIMEOUT、408、429、5xx 属于执行结果未知态，必须保留同一 Idempotency-Key 供重试去重。
 */
export function isDefiniteClientRejection(error: unknown): boolean {
  let status: number | undefined;
  let code: string | undefined;

  if (isAppError(error)) {
    status = error.status;
    code = error.code;
  } else if (error && typeof error === 'object') {
    const rec = error as { status?: unknown; code?: unknown };
    if (typeof rec.status === 'number') status = rec.status;
    if (typeof rec.code === 'string') code = rec.code;
  }

  if (code === 'TIMEOUT') return false;
  if (status === undefined || !Number.isFinite(status)) return false;
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function normalizeDomains(domains?: RefreshDomain | RefreshDomain[]): RefreshDomain[] {
  if (!domains) return [];
  return Array.isArray(domains) ? domains.filter(Boolean) : [domains];
}

function extractEntityUpdatedAt(entity: unknown): number | string | null {
  if (!entity || typeof entity !== 'object') return null;
  const rec = entity as Record<string, unknown>;
  const raw = rec.updatedAt ?? rec.updated_at;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return null;
}

/**
 * 商贸与 ERP 统一写命令管道 Composable
 *
 * 收口全站高频写操作基础设施：
 * 1. 防重入锁（pending ref）
 * 2. 区分「超时未知态（复用 key）」vs「服务端明确 4xx（轮换 key）」的幂等追踪器
 * 3. 打开实体时捕获的乐观锁快照 expectedUpdatedAt
 * 4. 统一 extractErrorMessage 透出后端业务原因
 * 5. 成功后自动通过版本化 useAppRefreshBus 发布领域刷新
 */
export function useDomainCommand<TPayload = void, TResult = unknown>(
  options: UseDomainCommandOptions<TPayload, TResult>
) {
  const { publishDomainRefresh } = useAppRefreshBus();
  const tracker: IdempotencyKeyTracker = createIdempotencyKeyTracker(
    options.createKey || createIdempotencyKey
  );

  const pending: Ref<boolean> = ref(false);
  const lastError: Ref<string | null> = ref(null);
  const snapshotUpdatedAt: Ref<number | string | null> = ref(null);

  const captureSnapshot = (entityOrTimestamp: unknown): number | string | null => {
    if (typeof entityOrTimestamp === 'number' && Number.isFinite(entityOrTimestamp)) {
      snapshotUpdatedAt.value = entityOrTimestamp;
      return snapshotUpdatedAt.value;
    }
    if (typeof entityOrTimestamp === 'string' && entityOrTimestamp.trim()) {
      snapshotUpdatedAt.value = entityOrTimestamp.trim();
      return snapshotUpdatedAt.value;
    }
    snapshotUpdatedAt.value = extractEntityUpdatedAt(entityOrTimestamp);
    return snapshotUpdatedAt.value;
  };

  const resetIdempotency = (): void => {
    tracker.reset();
  };

  const reset = (): void => {
    tracker.reset();
    lastError.value = null;
    snapshotUpdatedAt.value = null;
  };

  const execute = async (
    payload: TPayload,
    execOptions: DomainCommandExecuteOptions<TPayload, TResult> = {}
  ): Promise<DomainCommandResult<TResult>> => {
    if (pending.value) {
      return { ok: false, skipped: true };
    }

    const expectedUpdatedAt =
      execOptions.expectedUpdatedAt !== undefined
        ? execOptions.expectedUpdatedAt
        : snapshotUpdatedAt.value;

    const fingerprint = {
      command: options.name,
      scope: execOptions.idempotencyScope !== undefined ? execOptions.idempotencyScope : payload,
    };
    const idempotencyKey = tracker.resolve(fingerprint, execOptions.idempotencyKey);

    pending.value = true;
    lastError.value = null;

    const ctx: DomainCommandRunContext<TPayload> = {
      payload,
      idempotencyKey,
      expectedUpdatedAt,
    };

    try {
      const result = await options.run(ctx);
      const succeeded = options.isSuccessResult ? options.isSuccessResult(result) : true;

      if (!succeeded) {
        return { ok: false, data: result };
      }

      tracker.reset();

      const domains = normalizeDomains(execOptions.refreshDomains ?? options.refreshDomains);
      for (const domain of domains) {
        publishDomainRefresh(domain, {
          command: options.name,
          ...(execOptions.refreshDetail || {}),
        });
      }

      const successMsg = execOptions.successMessage ?? options.successMessage;
      if (successMsg && options.addToast) {
        options.addToast({ message: successMsg, type: 'success' });
      }

      if (execOptions.onSuccess) {
        await execOptions.onSuccess(result, ctx);
      }

      return { ok: true, data: result };
    } catch (error: unknown) {
      if (isAbortError(error)) {
        return { ok: false, error, skipped: true };
      }

      if (isDefiniteClientRejection(error)) {
        tracker.reset();
      }

      const message = extractErrorMessage(
        error,
        execOptions.errorFallback ?? options.errorFallback ?? ''
      );
      lastError.value = message || null;

      if (message && options.addToast) {
        options.addToast({ message, type: 'error' });
      }

      execOptions.onError?.(error, message);
      return { ok: false, error, errorMessage: message };
    } finally {
      pending.value = false;
    }
  };

  return {
    pending,
    lastError,
    snapshotUpdatedAt,
    captureSnapshot,
    execute,
    resetIdempotency,
    reset,
  };
}
