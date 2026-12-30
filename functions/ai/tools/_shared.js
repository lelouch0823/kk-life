/**
 * AI 工具共享参数校验、分页元信息与脱敏原语
 * @module ai/tools/_shared
 */
import { z } from 'zod';

export const EmptyArgsSchema = z.object({}).passthrough();

export const LimitSchema = z.preprocess(
  (v) => (v === '' || v === null || v === undefined ? undefined : v),
  z.coerce
    .number()
    .int()
    .min(1)
    .max(1000)
    .transform((n) => Math.min(20, n))
    .optional()
);

export const PageSchema = z.preprocess(
  (v) => (v === '' || v === null || v === undefined ? undefined : v),
  z.coerce
    .number()
    .int()
    .min(1)
    .max(100000)
    .transform((n) => Math.min(50, n))
    .optional()
);

export const OptionalShortString = z.string().trim().max(200).optional();
export const RequiredIdSchema = z.string().trim().min(1).max(120);
export const FlexibleBoolSchema = z.union([z.boolean(), z.number(), z.string()]).optional();

export const COST_SENSITIVE_FIELDS = new Set([
  'cost_price',
  'costPrice',
  'avg_unit_cost',
  'avgUnitCost',
  'avg_freight',
  'avgFreight',
  'avg_tariff',
  'avgTariff',
  'unit_cost',
  'unitCost',
  'estimated_shipping_cost',
  'estimatedShippingCost',
  'estimated_tariff_cost',
  'estimatedTariffCost',
  'actual_shipping_cost',
  'actualShippingCost',
  'actual_tariff_cost',
  'actualTariffCost',
  'allocated_freight',
  'allocatedFreight',
  'allocated_tariff',
  'allocatedTariff',
  'settled_landed_cost',
  'settledLandedCost',
  'suggested_purchase_price',
  'suggestedPurchasePrice',
  'total_inventory_value',
  'totalInventoryValue',
  'landed_cost',
  'landedCost',
  'purchase_cost',
  'purchaseCost',
  'gross_profit',
  'grossProfit',
  'margin_rate',
  'marginRate',
  'cost',
]);

const SECRET_SENSITIVE_FIELDS = new Set([
  'password',
  'password_hash',
  'passwordHash',
  'webhook_secret',
  'webhookSecret',
  'secret',
  'api_key',
  'apiKey',
  'AI_API_KEY',
  'private_key',
  'privateKey',
  'client_secret',
  'clientSecret',
  'access_token',
  'refresh_token',
]);

export function parseLimit(input, defaultLimit = 10, maxLimit = 20) {
  const n = Number.parseInt(String(input ?? ''), 10);
  if (!Number.isFinite(n)) return defaultLimit;
  return Math.min(maxLimit, Math.max(1, n));
}

export function parsePage(input, maxPage = 50) {
  const n = Number.parseInt(String(input ?? ''), 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(maxPage, n);
}

export function normalizeTotal(candidate, fallback = 0) {
  const n = Number(candidate);
  if (Number.isFinite(n) && n >= 0) return n;
  return Number(fallback) || 0;
}

export function normalizeEntityStatus(value, fallback = 'active') {
  const normalized = String(value || '')
    .trim()
    .toLowerCase();
  return normalized || fallback;
}

export function normalizeBooleanFlag(value) {
  if (value === true || value === false) return value;
  if (typeof value === 'number') return value === 1;
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

export function withPagingMeta({ items, total, limit, page = 1, scope = {} }) {
  const safeItems = Array.isArray(items) ? items : [];
  const safeTotal = normalizeTotal(total, safeItems.length);
  const safePage = parsePage(page);
  return {
    items: safeItems,
    total: safeTotal,
    returned: safeItems.length,
    page: safePage,
    limit,
    hasMore: safePage * limit < safeTotal,
    scope,
  };
}

export function stripFieldsRecursive(value, fieldsSet, depth = 0) {
  if (depth > 10 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripFieldsRecursive(item, fieldsSet, depth + 1));
  }
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    if (fieldsSet.has(key)) continue;
    output[key] = stripFieldsRecursive(entry, fieldsSet, depth + 1);
  }
  return output;
}

export function stripCostFieldsRecursive(value, depth = 0) {
  return stripFieldsRecursive(value, COST_SENSITIVE_FIELDS, depth);
}

export function stripSecretsRecursive(value) {
  return stripFieldsRecursive(value, SECRET_SENSITIVE_FIELDS, 0);
}

export function getRepo(ctx, key) {
  return ctx?.repos?.[key] || null;
}

export function unavailable(message) {
  return { error: true, message };
}

const AUDIT_SENSITIVE_KEY_PATTERN =
  /(password|secret|token|api[_-]?key|credential|authorization|cookie|pepper)/i;

function redactAuditValue(value, depth = 0) {
  if (depth > 4) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.slice(0, 240);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value))
    return value.slice(0, 10).map((item) => redactAuditValue(item, depth + 1));
  const out = {};
  for (const [key, entry] of Object.entries(value).slice(0, 30)) {
    out[key] = AUDIT_SENSITIVE_KEY_PATTERN.test(key)
      ? '[REDACTED]'
      : redactAuditValue(entry, depth + 1);
  }
  return out;
}

export function sanitizeAuditMetadata(rawMetadata, maxChars = 1200) {
  if (rawMetadata === null || rawMetadata === undefined || rawMetadata === '') return null;
  let parsed = rawMetadata;
  if (typeof rawMetadata === 'string') {
    try {
      parsed = JSON.parse(rawMetadata);
    } catch {
      return rawMetadata.slice(0, maxChars);
    }
  }
  const redacted = redactAuditValue(parsed);
  const serialized = JSON.stringify(redacted);
  if (!serialized) return null;
  if (serialized.length <= maxChars) return redacted;
  return `${serialized.slice(0, maxChars)}...`;
}
