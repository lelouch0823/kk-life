/**
 * tools/defect-triage/ai-client.mjs
 *
 * 自包含 OpenAI 兼容 HTTP LLM 客户端（零第三方依赖）。
 * - 严格 SSRF 端点校验：仅允许公网 https 域名，拒绝内网/回环/链路本地/单标签主机/userinfo；
 * - 硬超时 + redirect: 'manual' + 非 2xx 错误消息绝不泄露 apiKey 或响应 body 原文。
 */

function isPrivateIpv4(hostname) {
  const m = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => n > 255)) return true;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function isUnsafeIpv6(hostname) {
  if (!hostname.includes(':')) return false;
  const h = hostname.toLowerCase();
  if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd')) return true;
  // 链路本地 fe80::/10 覆盖 fe80 - febf
  const firstGroup = h.split(':').find((g) => g.length > 0);
  if (firstGroup && /^[0-9a-f]{1,4}$/.test(firstGroup)) {
    const first = parseInt(firstGroup, 16);
    if ((first & 0xffc0) === 0xfe80) return true;
  }
  // IPv4-mapped IPv6（如 [::ffff:7f00:1] 或 [::ffff:127.0.0.1]）需还原内嵌 IPv4 检查私网段
  if (h.startsWith('::ffff:')) {
    const tail = h.slice('::ffff:'.length);
    if (tail.includes('.')) return isPrivateIpv4(tail);
    const groups = tail.split(':');
    if (groups.length === 2 && groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) {
      const hi = parseInt(groups[0], 16);
      const lo = parseInt(groups[1], 16);
      const ip = [(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.');
      return isPrivateIpv4(ip);
    }
  }
  return false;
}

export function assertSafeAiEndpoint(apiUrl) {
  let url;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new Error('AI_ENDPOINT_INVALID_URL');
  }

  if (url.protocol !== 'https:') {
    throw new Error('AI_ENDPOINT_HTTPS_REQUIRED');
  }
  if (url.username || url.password) {
    throw new Error('AI_ENDPOINT_USERINFO_FORBIDDEN');
  }

  const rawHost = (url.hostname || '').toLowerCase().replace(/\.$/, '');
  const host = rawHost.replace(/^\[|\]$/g, '');
  if (!host) throw new Error('AI_ENDPOINT_HOST_REQUIRED');

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    throw new Error('AI_ENDPOINT_HOST_FORBIDDEN');
  }

  // 单标签无点主机（IPv6 含冒号除外）
  if (!host.includes('.') && !host.includes(':')) {
    throw new Error('AI_ENDPOINT_SINGLE_LABEL_FORBIDDEN');
  }

  if (isPrivateIpv4(host) || isUnsafeIpv6(host)) {
    throw new Error('AI_ENDPOINT_PRIVATE_IP_FORBIDDEN');
  }

  return url.toString().replace(/\/+$/, '');
}

export function createHttpAiClient({
  apiKey,
  apiUrl,
  model,
  timeoutMs = 15000,
  fetchImpl = fetch,
  temperature = 0.1,
} = {}) {
  return async function aiClient(messages, { signal } = {}) {
    if (!apiKey || !apiUrl || !model) {
      throw new Error('AI_CLIENT_NOT_CONFIGURED');
    }
    const base = assertSafeAiEndpoint(apiUrl);

    const timeoutSignal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : null;
    let combinedSignal = timeoutSignal || undefined;
    if (signal && timeoutSignal) {
      combinedSignal =
        typeof AbortSignal.any === 'function'
          ? AbortSignal.any([signal, timeoutSignal])
          : signal;
    } else if (signal) {
      combinedSignal = signal;
    }

    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature,
        stream: false,
      }),
      redirect: 'manual',
      signal: combinedSignal,
    });

    if (!res || res.status < 200 || res.status >= 300) {
      try {
        if (res?.body && typeof res.body.cancel === 'function') {
          await res.body.cancel();
        }
      } catch {
        // 忽略 cancel 失败
      }
      throw new Error(`AI_HTTP_${res?.status ?? 'UNKNOWN'}`);
    }

    const data = await res.json();
    return String(data?.choices?.[0]?.message?.content || '');
  };
}

export function extractJsonObjectOrArray(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: false, value: null };

  const candidates = [raw];
  const fenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1].trim()) {
    candidates.unshift(fenceMatch[1].trim());
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === 'object') {
        return { ok: true, value: parsed };
      }
    } catch {
      // 继续尝试子串提取
    }
  }

  const spans = [
    [raw.indexOf('{'), raw.lastIndexOf('}')],
    [raw.indexOf('['), raw.lastIndexOf(']')],
  ].filter(([start, end]) => start >= 0 && end > start);

  for (const [start, end] of spans) {
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1));
      if (parsed !== null && typeof parsed === 'object') {
        return { ok: true, value: parsed };
      }
    } catch {
      // 尝试下一种截取
    }
  }

  return { ok: false, value: null };
}
