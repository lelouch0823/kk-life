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
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && octets[2] === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

function ipv4FromHexGroups(groups) {
  if (
    !Array.isArray(groups) ||
    groups.length !== 2 ||
    !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))
  ) {
    return null;
  }
  const hi = parseInt(groups[0], 16);
  const lo = parseInt(groups[1], 16);
  return [(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.');
}

function isUnsafeIpv6(hostname) {
  if (!hostname.includes(':')) return false;
  const h = hostname.toLowerCase();
  if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd')) return true;
  // 链路本地 fe80::/10 覆盖 fe80 - febf；site-local fec0::/10 覆盖 fec0 - feff
  const firstGroup = h.split(':').find((g) => g.length > 0);
  if (firstGroup && /^[0-9a-f]{1,4}$/.test(firstGroup)) {
    const first = parseInt(firstGroup, 16);
    if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true;
  }
  // IPv4-mapped IPv6（如 [::ffff:7f00:1] 或 [::ffff:127.0.0.1]）需还原内嵌 IPv4 检查私网段
  if (h.startsWith('::ffff:')) {
    const tail = h.slice('::ffff:'.length);
    if (tail.includes('.')) return isPrivateIpv4(tail);
    const ip = ipv4FromHexGroups(tail.split(':'));
    if (ip) return isPrivateIpv4(ip);
  }
  // NAT64 64:ff9b::/96（含其内嵌私网 IPv4 一律按非公网地址拒绝）
  if (h.startsWith('64:ff9b:') || h.startsWith('0064:ff9b:')) {
    return true;
  }
  // IPv4-compatible ::/96（如 [::7f00:1] 内嵌 127.0.0.1）提取末 32 位还原检查
  if (h.startsWith('::')) {
    const tail = h.slice(2);
    if (tail.includes('.')) return isPrivateIpv4(tail);
    const parts = tail.split(':').filter(Boolean);
    const ip = ipv4FromHexGroups(parts.slice(-2));
    if (ip) return isPrivateIpv4(ip);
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
  return async function aiClient(messages, { signal, timeoutMs: callTimeoutMs } = {}) {
    if (!apiKey || !apiUrl || !model) {
      throw new Error('AI_CLIENT_NOT_CONFIGURED');
    }
    const base = assertSafeAiEndpoint(apiUrl);
    const defaultBudget = Number(timeoutMs) > 0 ? Number(timeoutMs) : 15_000;
    const budget =
      Number(callTimeoutMs) > 0 ? Math.min(defaultBudget, Number(callTimeoutMs)) : defaultBudget;

    const timeoutSignal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(budget)
        : null;
    let combinedSignal = timeoutSignal || undefined;
    if (signal && timeoutSignal) {
      combinedSignal =
        typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSignal]) : signal;
    } else if (signal) {
      combinedSignal = signal;
    }

    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('AI_REQUEST_TIMEOUT'));
      }, budget);
    });

    try {
      const res = await Promise.race([
        fetchImpl(`${base}/chat/completions`, {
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
        }),
        timeoutPromise,
      ]);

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

      // 流式读取响应并实时限制字节上限（4MB），超限或超时立即 cancel 响应流防内存打爆
      const maxResponseBytes = 4 * 1024 * 1024;
      let data;
      if (res?.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let totalBytes = 0;
        try {
          while (true) {
            const { done, value } = await Promise.race([reader.read(), timeoutPromise]);
            if (done) break;
            if (value !== undefined && value !== null) {
              const buf = Buffer.isBuffer(value)
                ? value
                : value instanceof Uint8Array
                  ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
                  : Buffer.from(String(value), 'utf8');
              totalBytes += buf.byteLength;
              if (totalBytes > maxResponseBytes) {
                try {
                  await reader.cancel('AI_RESPONSE_TOO_LARGE');
                } catch {
                  // ignore cancel error
                }
                throw new Error('AI_RESPONSE_TOO_LARGE');
              }
              chunks.push(buf);
            }
          }
          const bodyText = Buffer.concat(chunks, totalBytes).toString('utf8');
          data = JSON.parse(bodyText);
        } catch (err) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel error
          }
          throw err;
        } finally {
          try {
            reader.releaseLock?.();
          } catch {
            // ignore releaseLock error
          }
        }
      } else if (typeof res.text === 'function') {
        const bodyText = await Promise.race([res.text(), timeoutPromise]);
        if (
          typeof bodyText !== 'string' ||
          Buffer.byteLength(bodyText, 'utf8') > maxResponseBytes
        ) {
          throw new Error('AI_RESPONSE_TOO_LARGE');
        }
        data = JSON.parse(bodyText);
      } else {
        data = await Promise.race([res.json(), timeoutPromise]);
      }
      return String(data?.choices?.[0]?.message?.content || '');
    } finally {
      if (timer) clearTimeout(timer);
    }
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
