import { ref, getCurrentScope, onScopeDispose } from 'vue';
import { API } from '@/utils/constants';
import { useRequestAdapters } from '@/composables/useRequestAdapters';

const isAbortError = (err) =>
  Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));

/**
 * 计算预检请求 payload 的身份签名（含门店、顶层交期与各行商品/规格/数量/交期）。
 * 只有当前表单与最近成功返回的预检签名完全一致时，才允许展示/采纳该结果。
 */
export function signatureOfPrecheckPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const rawLines = Array.isArray(payload.lines) ? payload.lines : [];
  return JSON.stringify({
    storeId: payload.storeId || null,
    deadline: payload.deadline || '',
    lines: rawLines.map((line) => ({
      key: line?.key ?? line?.lineKey ?? '',
      productId: line?.productId || null,
      variantId: line?.variantId || null,
      quantity: line?.quantity ?? null,
      deadline: line?.deadline || '',
    })),
  });
}

/**
 * 纯函数：仅当结果签名与当前 payload 签名一致时返回可用于展示/采纳的结果。
 * 不一致时返回 null（杜绝切商品/改数量防抖窗口内把旧建议挂到新商品名下）。
 */
export function computePrecheckDisplayResult(result, resultSig, currentSig, resolveName) {
  if (!result || !resultSig || resultSig !== currentSig) return null;
  const list = Array.isArray(result.lines) ? result.lines : [];
  return {
    ...result,
    lines: list.map((line) => ({
      ...line,
      name:
        (typeof resolveName === 'function' && resolveName(line.lineKey)) || line.name,
    })),
  };
}

/**
 * 预订单阶段一规则预检 composable（销售端纯 JS）
 * - 防抖 + AbortController 取消上一次未完成请求 + 单调递增请求序号丢弃乱序旧响应
 * - 失败静默降级，绝不弹阻断错误、不抛未捕获异常，下单流程不受预检失败影响
 * - 可选传入 { requestSales } 便于单元测试注入；默认惰性解析 useRequestAdapters()
 */
export function usePreorderPrecheck(options = {}) {
  const result = ref(null);
  const resultSignature = ref('');
  const loading = ref(false);
  const error = ref('');

  let timer = null;
  let controller = null;
  let requestSeq = 0;
  let disposed = false;

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const clearPrecheck = () => {
    clearTimer();
    if (controller) {
      controller.abort();
      controller = null;
    }
    requestSeq += 1;
    result.value = null;
    resultSignature.value = '';
    loading.value = false;
    error.value = '';
  };

  const runPrecheck = async (payloadOrFn) => {
    clearTimer();
    if (disposed) return null;

    let payload = null;
    try {
      payload = typeof payloadOrFn === 'function' ? payloadOrFn() : payloadOrFn;
    } catch {
      return null;
    }

    if (!payload || typeof payload !== 'object') {
      clearPrecheck();
      return null;
    }

    const payloadSignature = signatureOfPrecheckPayload(payload);
    if (controller) controller.abort();
    const currentController = new AbortController();
    controller = currentController;
    const seq = ++requestSeq;
    loading.value = true;
    error.value = '';

    try {
      const requestSales = options.requestSales || useRequestAdapters().requestSales;
      const res = await requestSales(API.SALES_ORDER_PRECHECK, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: currentController.signal,
      });

      const json = res && typeof res.json === 'function' ? await res.json().catch(() => null) : res;
      if (disposed || seq !== requestSeq) return null;

      if (
        (res && typeof res.ok === 'boolean' && res.ok === false) ||
        json?.success === false ||
        !json
      ) {
        throw new Error(json?.error || json?.message || 'precheck request failed');
      }

      result.value = json.data || null;
      resultSignature.value = payloadSignature;
      error.value = '';
      return result.value;
    } catch (err) {
      if (disposed || seq !== requestSeq || currentController.signal.aborted || isAbortError(err)) {
        return null;
      }
      // 静默降级：保留上次成功结果，不打扰下单
      error.value = err?.message || '';
      return null;
    } finally {
      if (seq === requestSeq) {
        loading.value = false;
      }
    }
  };

  const schedulePrecheck = (payloadOrFn, delay = 500) => {
    clearTimer();
    if (disposed) return;
    timer = setTimeout(
      () => {
        timer = null;
        void runPrecheck(payloadOrFn);
      },
      Math.max(0, Number(delay) || 0)
    );
  };

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true;
      clearPrecheck();
    });
  }

  return {
    result,
    resultSignature,
    loading,
    error,
    schedulePrecheck,
    runPrecheck,
    clearPrecheck,
  };
}
