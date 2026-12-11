/**
 * 幂等键工具
 *
 * 资金/库存类命令（收款、退款、建单、行级履约）必须携带 Idempotency-Key：
 * - 传输层重放（连接重置后的浏览器重发、上层重试）凭同键去重；
 * - 服务端 command_idempotency 按键返回首次结果，而非二次执行。
 *
 * 键的生命周期 = 一次"逻辑操作"：在操作发起时（表单提交、按钮回调）生成
 * 一次，同一逻辑操作的所有 HTTP 尝试复用；不是每个 HTTP 请求一个新键。
 */

/** 生成新的幂等键（UUID，带前缀便于日志排查） */
export function createIdempotencyKey(): string {
  const uuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `idem-${uuid}`;
}

const IDEMPOTENCY_HEADER = 'Idempotency-Key';

/** 判断请求是否为需要幂等键的变更方法 */
export function isMutationMethod(method: string | undefined): boolean {
  const normalized = (method || 'GET').toUpperCase();
  return normalized === 'POST' || normalized === 'PATCH' || normalized === 'PUT';
}

/**
 * 为 fetch 选项注入幂等键（若调用方未显式提供）。
 * 在 http-core 的 request() 内调用，保证全站变更请求默认带键。
 */
export function injectIdempotencyKey(
  headers: HeadersInit | undefined,
  method: string | undefined
): HeadersInit {
  const base = new Headers(headers ?? {});
  if (isMutationMethod(method) && !base.has(IDEMPOTENCY_HEADER)) {
    base.set(IDEMPOTENCY_HEADER, createIdempotencyKey());
  }
  return base;
}

export interface IdempotencyKeyTracker {
  /** 获取当前操作载荷对应的幂等键（同目标同载荷失败重试自动复用，载荷变更自动轮换） */
  resolve(scopeAndPayload: unknown, explicitKey?: string): string;
  /** 操作成功或弹窗/表单会话重置时清空缓存键，确保下次同参提交视为全新命令 */
  reset(): void;
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
    .join(',')}}`;
}

/**
 * 创建操作会话级幂等键追踪器：
 * - 同一操作与请求体在失败后点击重试时稳定复用同一 Idempotency-Key；
 * - 用户修改表单字段（请求体指纹变化）时自动轮换新键，避免后端 409 IDEMPOTENCY_KEY_CONFLICT；
 * - 操作成功或弹窗关闭时调用 reset() 清空。
 */
export function createIdempotencyKeyTracker(
  createKey: () => string = createIdempotencyKey
): IdempotencyKeyTracker {
  let activeFingerprint: string | null = null;
  let activeKey: string | null = null;

  return {
    resolve(scopeAndPayload: unknown, explicitKey?: string): string {
      if (explicitKey) return explicitKey;
      const nextFingerprint = stableSerialize(scopeAndPayload);
      if (activeKey && activeFingerprint === nextFingerprint) {
        return activeKey;
      }
      activeFingerprint = nextFingerprint;
      activeKey = createKey();
      return activeKey;
    },
    reset(): void {
      activeFingerprint = null;
      activeKey = null;
    },
  };
}
