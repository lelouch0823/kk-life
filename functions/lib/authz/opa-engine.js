import { loadPolicy } from '@open-policy-agent/opa-wasm';
import { POLICY_DATA } from './generated/policy-artifact.js';

// 仅缓存已解析完成的同步对象，严禁缓存未决 Promise 跨请求 await（Workers handle_cross_request_promise_resolution）
let cachedPolicy = null;
const DECISION_ENTRYPOINT = 'kk/authz/decision';
let cachedWasmInput = null;

function readDecision(resultSet) {
  const decision = resultSet?.[0]?.result;
  if (!decision || typeof decision.allow !== 'boolean') {
    throw new Error('invalid OPA decision payload');
  }
  return decision;
}

function isWorkersRuntime() {
  return typeof WebSocketPair === 'function';
}

async function loadNodeWasmModule() {
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');

  const wasmPath = join(
    process.cwd(),
    'functions',
    'lib',
    'authz',
    'generated',
    'policy-artifact.wasm'
  );
  const wasmBytes = await readFile(wasmPath);
  return globalThis.WebAssembly.compile(wasmBytes);
}

async function getPolicyWasmInput() {
  if (cachedWasmInput) {
    return cachedWasmInput;
  }

  const wasmInput = isWorkersRuntime()
    ? await (async () => {
        const { getWorkerWasmModule } = await import('./wasm-loader.worker.js');
        return getWorkerWasmModule();
      })()
    : await loadNodeWasmModule();

  cachedWasmInput = wasmInput;
  return wasmInput;
}

async function initPolicy() {
  const wasmInput = await getPolicyWasmInput();
  const policy = await loadPolicy(wasmInput);
  policy.setData(POLICY_DATA);
  return policy;
}

async function getPolicy() {
  if (cachedPolicy) {
    return cachedPolicy;
  }

  const policy = await initPolicy();
  cachedPolicy = policy;
  return policy;
}

function evaluateWithEntrypoint(policy, input) {
  const resultSet = policy.evaluate(input, DECISION_ENTRYPOINT);
  return readDecision(resultSet);
}

function evaluateWithDefault(policy, input) {
  const resultSet = policy.evaluate(input);
  return readDecision(resultSet);
}

export async function evaluateDecisionWithOpa(input = {}) {
  const policy = await getPolicy();

  try {
    return evaluateWithEntrypoint(policy, input);
  } catch (_entrypointErr) {
    // Keep compatibility with runtimes that only support default evaluation path.
    return evaluateWithDefault(policy, input);
  }
}

export function clearOpaPolicyCacheForTests() {
  cachedPolicy = null;
  cachedWasmInput = null;
}
