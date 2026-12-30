import { ref, getCurrentScope, onScopeDispose } from 'vue';
import { API } from '@/utils/constants';
import { useRequestAdapters } from '@/composables/useRequestAdapters';

const isAbortError = (err) =>
  Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));

/**
 * 预订单阶段一规则预检 composable（销售端纯 JS）
 * - 防抖 + AbortController 取消上一次未完成请求 + 单调递增请求序号丢弃乱序旧响应
 * - 失败静默降级，绝不弹阻断错误、不抛未捕获异常，下单流程不受预检失败影响
 * - 可选传入 { requestSales } 便于单元测试注入；默认惰性解析 useRequestAdapters()
 */
export function usePreorderPrecheck(options = {}) {
  const result = ref(null);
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
      result.value = null;
      loading.value = false;
      return null;
    }

    if (controller) controller.abort();
    const currentController = new AbortController();
    controller = currentController;
    const seq = ++requestSeq;
    loading.value = true;
    error.value = '';

    try {
      const requestSales =
        options.requestSales || useRequestAdapters().requestSales;
      const res = await requestSales(API.SALES_ORDER_PRECHECK, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: currentController.signal,
      });

      const json =
        res && typeof res.json === 'function' ? await res.json().catch(() => null) : res;
      if (disposed || seq !== requestSeq) return null;

      if (
        (res && typeof res.ok === 'boolean' && res.ok === false) ||
        json?.success === false ||
        !json
      ) {
        throw new Error(json?.error || json?.message || 'precheck request failed');
      }

      result.value = json.data || null;
      error.value = '';
      return result.value;
    } catch (err) {
      if (
        disposed ||
        seq !== requestSeq ||
        currentController.signal.aborted ||
        isAbortError(err)
      ) {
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
    timer = setTimeout(() => {
      timer = null;
      void runPrecheck(payloadOrFn);
    }, Math.max(0, Number(delay) || 0));
  };

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true;
      clearPrecheck();
    });
  }

  return {
    result,
    loading,
    error,
    schedulePrecheck,
    runPrecheck,
    clearPrecheck,
  };
}
