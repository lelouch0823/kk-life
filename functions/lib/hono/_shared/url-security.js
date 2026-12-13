/**
 * URL 安全验证工具（SSRF 纵深防护）
 * 覆盖 IPv4/IPv6 全特殊网段、IPv6 嵌入式 IPv4（::/96、NAT64 64:ff9b::/96、
 * IPv4-mapped ::ffff:0:0/96、IPv4-translated ::ffff:0:0:0/96、6to4、Teredo、Site-Local）、
 * Userinfo 凭据注入以及保留内网域名（*.localhost / *.local / *.internal / *.arpa / 单标签主机）。
 *
 * @module lib/hono/_shared/url-security
 */

import { BadRequestError } from '../errors.js';

const RESERVED_INTERNAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

const RESERVED_INTERNAL_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.arpa',
  '.home.arpa',
  '.intranet',
  '.corp',
  '.lan',
];

function normalizeHostname(hostname = '') {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

/**
 * 严格判定是否为显式本机回环字面量（仅允许用于开发模式 `allowLocalhost: true`）
 */
function isStrictLoopbackLiteral(hostname) {
  const host = normalizeHostname(hostname);
  return (
    host === 'localhost' ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(
      host
    )
  );
}

function isLoopbackHost(hostname) {
  const host = normalizeHostname(hostname);
  return (
    isStrictLoopbackLiteral(host) ||
    host.endsWith('.localhost') ||
    /^127\./.test(host)
  );
}

function parseIpv4Literal(hostname) {
  const host = normalizeHostname(hostname);
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/.test(part))) return null;
  const nums = parts.map((part) => Number(part));
  if (nums.some((num) => !Number.isInteger(num) || num < 0 || num > 255)) return null;
  return nums;
}

function ipv4ToNumber(nums) {
  return nums[0] * 0x1000000 + nums[1] * 0x10000 + nums[2] * 0x100 + nums[3];
}

function ipv4InCidr(nums, base, prefixLength) {
  const baseNums = parseIpv4Literal(base);
  if (!baseNums) return false;

  const shift = 32 - prefixLength;
  return (
    Math.floor(ipv4ToNumber(nums) / 2 ** shift) === Math.floor(ipv4ToNumber(baseNums) / 2 ** shift)
  );
}

function isPrivateIpv4(hostname) {
  const nums = parseIpv4Literal(hostname);
  if (!nums) return false;

  return [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ].some(([base, prefixLength]) => ipv4InCidr(nums, base, prefixLength));
}

function parseIpv6ToBigInt(hostname) {
  let host = normalizeHostname(hostname);
  if (!host.includes(':')) return null;
  // 拒绝带 zone id（例如 fe80::1%eth0）
  if (host.includes('%')) return null;

  if (host.includes('.')) {
    const lastColon = host.lastIndexOf(':');
    const ipv4 = parseIpv4Literal(host.slice(lastColon + 1));
    if (!ipv4) return null;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    host = `${host.slice(0, lastColon)}:${high}:${low}`;
  }

  const doubleColonParts = host.split('::');
  if (doubleColonParts.length > 2) return null;

  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
  const right =
    doubleColonParts.length === 2 && doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
  const hasCompression = doubleColonParts.length === 2;
  const hextetPattern = /^[0-9a-f]{1,4}$/i;
  if ([...left, ...right].some((part) => !hextetPattern.test(part))) return null;

  const missing = 8 - left.length - right.length;
  if ((hasCompression && missing < 1) || (!hasCompression && missing !== 0)) return null;

  const hextets = [...left, ...Array(missing).fill('0'), ...right].map((part) =>
    Number.parseInt(part, 16)
  );
  if (
    hextets.length !== 8 ||
    hextets.some((part) => !Number.isInteger(part) || part < 0 || part > 0xffff)
  ) {
    return null;
  }

  return hextets.reduce((acc, part) => (acc << 16n) + BigInt(part), 0n);
}

function ipv6InCidr(value, base, prefixLength) {
  const baseValue = parseIpv6ToBigInt(base);
  if (baseValue == null) return false;
  const shift = 128n - BigInt(prefixLength);
  return value >> shift === baseValue >> shift;
}

const BLOCKED_IPV6_CIDRS = [
  // IPv4-compatible IPv6（覆盖 ::/128、::1/128 及 ::127.0.0.1 / ::169.254.169.254 等全部嵌入式 IPv4）
  ['::', 96],
  // IPv4-mapped IPv6（::ffff:0:0/96）
  ['::ffff:0:0', 96],
  // IPv4-translated IPv6（RFC 2765 ::ffff:0:0:0/96）
  ['::ffff:0:0:0', 96],
  // NAT64 Well-Known Prefix（RFC 6052 64:ff9b::/96）
  ['64:ff9b::', 96],
  // NAT64 Local-Use Prefix（RFC 8215 64:ff9b:1::/48）
  ['64:ff9b:1::', 48],
  // Discard-Only Address Block
  ['100::', 64],
  // Teredo tunneling（可嵌入任意私网 IPv4）
  ['2001::', 32],
  // Benchmarking
  ['2001:2::', 48],
  // ORCHID / ORCHIDv2
  ['2001:10::', 28],
  ['2001:20::', 28],
  // Documentation
  ['2001:db8::', 32],
  // 6to4（可嵌入任意私网 IPv4）
  ['2002::', 16],
  // Unique Local Addresses (ULA)
  ['fc00::', 7],
  // Link-Local Unicast
  ['fe80::', 10],
  // Deprecated Site-Local（RFC 3879）
  ['fec0::', 10],
  // Multicast
  ['ff00::', 8],
];

function isPrivateOrBlockedIpv6(hostname) {
  const host = normalizeHostname(hostname);
  if (!host.includes(':')) return false;

  const value = parseIpv6ToBigInt(host);
  // 含冒号但无法合法解析（例如带 zone id 的 link-local）一律 fail-closed 拦截
  if (value == null) return true;

  return BLOCKED_IPV6_CIDRS.some(([base, prefixLength]) => ipv6InCidr(value, base, prefixLength));
}

function isReservedOrSingleLabelHostname(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (host.includes(':')) return false; // IPv6 字面量由 IPv6 分支处理
  if (parseIpv4Literal(host)) return false; // IPv4 字面量由 IPv4 分支处理

  if (RESERVED_INTERNAL_HOSTNAMES.has(host)) return true;
  if (RESERVED_INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  // 单标签无点主机名（如 http://redis/、http://metadata/、http://internal-api/）
  if (!host.includes('.')) return true;

  return false;
}

/**
 * 验证外部 URL 安全性（防止 SSRF）
 * 检查 URL 格式、Userinfo、协议、私网 IPv4/IPv6（含嵌入式 IPv4）与保留内网域名。
 *
 * @param {string} urlStr - 待验证的 URL 字符串
 * @param {Object} [options] - 选项
 * @param {boolean} [options.allowLocalhost=false] - 是否允许开发态本机回环（localhost/127.x/::1）
 * @param {boolean} [options.allowPrivate=false] - 是否允许内网地址（仅显式测试用途）
 * @param {boolean} [options.allowHttp=true] - 是否允许明文 http://（设为 false 强制仅 https://）
 * @returns {URL} 校验通过后的标准 URL 对象
 * @throws {BadRequestError} URL 不安全时抛出错误
 */
export function assertSafeExternalUrl(urlStr, options = {}) {
  const {
    allowLocalhost = false,
    allowPrivate = false,
    allowHttp = true,
  } = options;

  let url;
  try {
    url = new URL(urlStr);
  } catch {
    throw new BadRequestError('无效的 URL 格式');
  }

  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new BadRequestError('URL 必须使用 http 或 https 协议');
  }

  // 禁止在外部出站 URL 中嵌入 userinfo（防止凭据泄露或上游代理认证混淆）
  if (url.username || url.password) {
    throw new BadRequestError('外部 URL 不允许包含用户信息');
  }

  const hostname = normalizeHostname(url.hostname);
  if (!hostname) {
    throw new BadRequestError('无效的 URL 主机名');
  }

  const isStrictLoopback = isStrictLoopbackLiteral(hostname);
  if (allowPrivate) {
    if (!allowHttp && url.protocol !== 'https:' && !isStrictLoopback) {
      throw new BadRequestError('外部 URL 必须使用 https 协议');
    }
    return url;
  }

  if (isStrictLoopback && allowLocalhost) {
    return url;
  }

  const isBlocked =
    isLoopbackHost(hostname) ||
    isPrivateIpv4(hostname) ||
    isPrivateOrBlockedIpv6(hostname) ||
    isReservedOrSingleLabelHostname(hostname);

  if (isBlocked) {
    throw new BadRequestError('不允许使用内网地址');
  }

  if (!allowHttp && url.protocol !== 'https:') {
    throw new BadRequestError('外部 URL 必须使用 https 协议');
  }

  return url;
}

export function buildSafeExternalFetchOptions({ timeoutMs = 10000, ...options } = {}) {
  return {
    ...options,
    redirect: 'manual',
    signal: options.signal || AbortSignal.timeout(timeoutMs),
  };
}
