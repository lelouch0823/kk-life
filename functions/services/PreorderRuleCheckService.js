/**
 * PreorderRuleCheckService — 预订单阶段一「确定性规则前置校验」服务（零大模型、软预警不阻断）
 *
 * 三项硬检查：
 * 1. 其他门店可调拨现货提醒（尊重 stores.share_inventory_to_peers / has_local_inventory / is_active、
 *    排除当前下单门店，并通过 StoreInventoryService.resolveVisibleStoreInventory 遵守门店跨店可见策略）；
 * 2. MOQ / 步长 / 箱规校验与建议数量（复用 shared/utils/purchase-order-constraints.js，约束值只从 D1 读取）；
 * 3. 交期红线预警（deadline vs 采购前置期：商品 specifications 覆盖 > SystemSettings 默认配置 > 7 天缺省值）。
 *
 * 安全边界：本服务绝不查询或返回 cost_price / 采购底价 / 供应商信息，可同时供销售端与管理端安全调用。
 */

import { validateOrderQuantity } from '../../shared/utils/purchase-order-constraints.js';
import { isNonSellableBoutiqueCategory } from '../../shared/utils/category-taxonomy.js';
import { parseJsonObject } from '../api/utils/json.js';
import { StoreInventoryService } from './StoreInventoryService.js';
import {
  PREORDER_LEAD_TIME_SETTING_KEY,
  DEFAULT_LEAD_TIME_DAYS,
  LEAD_TIME_MIN_DAYS,
  LEAD_TIME_MAX_DAYS,
  isMissingTableError,
  parseSettingPositiveInt,
} from './_shared/procurement-settings.js';

export const DEFAULT_PREORDER_LEAD_TIME_DAYS = DEFAULT_LEAD_TIME_DAYS;
export { PREORDER_LEAD_TIME_SETTING_KEY };
export const MAX_PRECHECK_LINES = 100;
export const MAX_PEER_STORES_PER_LINE = 10;

const JSON_CHUNK_SIZE = 60;
const DAY_MS = 86_400_000;
const CN_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

function toPositiveIntOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.floor(n);
}

/**
 * 归一化交期输入为 YYYY-MM-DD；非法日期返回 null。
 */
export function normalizeDeadlineDate(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;

  const ymdMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (ymdMatch) {
    const [, y, m, d] = ymdMatch;
    const utcMidnight = Date.UTC(Number(y), Number(m) - 1, Number(d));
    const dt = new Date(utcMidnight);
    if (
      dt.getUTCFullYear() === Number(y) &&
      dt.getUTCMonth() === Number(m) - 1 &&
      dt.getUTCDate() === Number(d)
    ) {
      return `${y}-${m}-${d}`;
    }
    return null;
  }

  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) return null;
  const shifted = new Date(parsed + CN_TZ_OFFSET_MS);
  if (!Number.isFinite(shifted.getTime())) return null;
  try {
    return shifted.toISOString().slice(0, 10);
  } catch {
    return null;
  }
}

/**
 * 计算中国时区（UTC+8）下距离交期的自然日数（当天为 0，过期为负数）。
 */
export function computeRemainingCalendarDays(deadlineDate, nowMs = Date.now()) {
  const normalized = normalizeDeadlineDate(deadlineDate);
  if (!normalized) return null;
  const deadlineUtcMidnight = Date.parse(`${normalized}T00:00:00Z`);
  const todayShifted = new Date(Number(nowMs) + CN_TZ_OFFSET_MS);
  const todayUtcMidnight = Date.UTC(
    todayShifted.getUTCFullYear(),
    todayShifted.getUTCMonth(),
    todayShifted.getUTCDate()
  );
  return Math.round((deadlineUtcMidnight - todayUtcMidnight) / DAY_MS);
}

/**
 * 纯函数：交期红线分档。
 */
export function evaluateDeadlineRule({
  deadlineDate = null,
  leadTimeDays = DEFAULT_PREORDER_LEAD_TIME_DAYS,
  leadTimeSource = 'default',
  nowMs = Date.now(),
  cancelled = false,
} = {}) {
  const safeLeadDays = toPositiveIntOrNull(leadTimeDays) || DEFAULT_PREORDER_LEAD_TIME_DAYS;
  if (cancelled) {
    return {
      status: 'unknown',
      deadlineDate: normalizeDeadlineDate(deadlineDate),
      leadTimeDays: safeLeadDays,
      leadTimeSource,
      remainingDays: null,
      reasonCode: 'CANCELLED_LINE',
      message: '订单行已取消，无需校验交期',
    };
  }

  const normalizedDate = normalizeDeadlineDate(deadlineDate);
  const remainingDays = computeRemainingCalendarDays(normalizedDate, nowMs);
  if (remainingDays === null) {
    const hasDeadlineInput =
      deadlineDate !== null && deadlineDate !== undefined && String(deadlineDate).trim() !== '';
    return {
      status: 'unknown',
      deadlineDate: null,
      leadTimeDays: safeLeadDays,
      leadTimeSource,
      remainingDays: null,
      reasonCode: hasDeadlineInput ? 'INVALID_DEADLINE' : 'NO_DEADLINE',
      message: hasDeadlineInput
        ? '期望交期日期格式无效，请使用 YYYY-MM-DD 格式'
        : '未填写期望交期，无法判断采购前置期是否充裕',
    };
  }

  const warningThresholdDays = safeLeadDays + Math.ceil(safeLeadDays * 0.5);
  if (remainingDays < 0) {
    return {
      status: 'redline',
      deadlineDate: normalizedDate,
      leadTimeDays: safeLeadDays,
      leadTimeSource,
      remainingDays,
      reasonCode: 'DEADLINE_PASSED',
      message: `已超过期望交期 ${Math.abs(remainingDays)} 天（采购前置期 ${safeLeadDays} 天）`,
    };
  }
  if (remainingDays < safeLeadDays) {
    return {
      status: 'redline',
      deadlineDate: normalizedDate,
      leadTimeDays: safeLeadDays,
      leadTimeSource,
      remainingDays,
      reasonCode: 'INSUFFICIENT_LEAD_TIME',
      message: `剩余 ${remainingDays} 天，不足采购前置期 ${safeLeadDays} 天，按期交付存在红线风险`,
    };
  }
  if (remainingDays < warningThresholdDays) {
    return {
      status: 'warning',
      deadlineDate: normalizedDate,
      leadTimeDays: safeLeadDays,
      leadTimeSource,
      remainingDays,
      reasonCode: 'TIGHT_LEAD_TIME',
      message: `剩余 ${remainingDays} 天，仅略高于 ${safeLeadDays} 天前置期，交期缓冲偏紧`,
    };
  }
  return {
    status: 'ok',
    deadlineDate: normalizedDate,
    leadTimeDays: safeLeadDays,
    leadTimeSource,
    remainingDays,
    reasonCode: 'OK',
    message: `剩余 ${remainingDays} 天，可满足 ${safeLeadDays} 天采购前置期`,
  };
}

/**
 * 从商品 specifications 中提取前置期天数覆盖（支持 lead_time_days / leadTimeDays / procurementLeadTimeDays）。
 */
export function extractProductLeadTimeDays(specifications) {
  const spec = parseJsonObject(specifications, {});
  return (
    toPositiveIntOrNull(spec.lead_time_days) ||
    toPositiveIntOrNull(spec.leadTimeDays) ||
    toPositiveIntOrNull(spec.procurementLeadTimeDays) ||
    null
  );
}

function extractLineColorSize(line = {}) {
  const specs = parseJsonObject(line.specs || line.snapshot_specs || line.data?.specs, {});
  return {
    color: String(line.color || specs.color || '')
      .trim()
      .toLowerCase(),
    size: String(line.size || specs.size || '')
      .trim()
      .toLowerCase(),
  };
}

export { extractLineColorSize };

export class PreorderRuleCheckService {
  constructor(db, deps = {}) {
    this.db = db;
    this.storeInventoryService = deps.storeInventoryService || new StoreInventoryService(db);
    this.now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  }

  async _queryAllByJsonIds(sqlTemplate, ids) {
    const uniqueIds = [...new Set((ids || []).filter(Boolean))];
    if (!this.db || uniqueIds.length === 0) return [];
    const out = [];
    for (let i = 0; i < uniqueIds.length; i += JSON_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + JSON_CHUNK_SIZE);
      const { results = [] } = await this.db.prepare(sqlTemplate).bind(JSON.stringify(chunk)).all();
      out.push(...(results || []));
    }
    return out;
  }

  async _loadVariants(variantIds) {
    try {
      const rows = await this._queryAllByJsonIds(
        `SELECT pv.id, pv.product_id, pv.sku, pv.moq, pv.order_step, pv.pack_size, pv.status, pv.options_values,
                p.category AS product_category, pp.is_boutique_vm AS product_is_boutique_vm
         FROM product_variants pv
         JOIN products p ON p.id = pv.product_id
         LEFT JOIN product_projection pp ON pp.product_id = p.id
         WHERE pv.id IN (SELECT value FROM json_each(?))`,
        variantIds
      );
      // 过滤非卖品品类（专柜/VM 物料及其子分类）：投影 is_boutique_vm 与静态非卖品分类 ID/名称双重判定。
      // 不强求投影行已生成或 active_variant_count>0，避免历史无标绑定行因投影延迟而丢失已有 SKU 的 MOQ 校验。
      const sellableRows = rows.filter(
        (row) =>
          Number(row.product_is_boutique_vm || 0) !== 1 &&
          !isNonSellableBoutiqueCategory(row.product_category)
      );
      return new Map(sellableRows.map((row) => [row.id, row]));
    } catch (error) {
      if (isMissingTableError(error)) return new Map();
      throw error;
    }
  }

  async _loadProductLeadTimes(productIds) {
    const map = new Map();
    try {
      const rows = await this._queryAllByJsonIds(
        `SELECT id, specifications FROM products WHERE id IN (SELECT value FROM json_each(?))`,
        productIds
      );
      for (const row of rows) {
        const leadDays = extractProductLeadTimeDays(row.specifications);
        if (leadDays) map.set(row.id, leadDays);
      }
    } catch (error) {
      if (isMissingTableError(error)) return map;
      throw error;
    }
    return map;
  }

  async _loadDefaultLeadTimeDays() {
    try {
      const row = await this.db
        .prepare('SELECT "value" FROM SystemSettings WHERE "key" = ? LIMIT 1')
        .bind(PREORDER_LEAD_TIME_SETTING_KEY)
        .first();
      const parsed = parseSettingPositiveInt(
        row?.value,
        null,
        LEAD_TIME_MIN_DAYS,
        LEAD_TIME_MAX_DAYS
      );
      if (!parsed) return { days: DEFAULT_PREORDER_LEAD_TIME_DAYS, source: 'default' };
      return { days: parsed, source: 'setting' };
    } catch (error) {
      if (isMissingTableError(error)) {
        return { days: DEFAULT_PREORDER_LEAD_TIME_DAYS, source: 'default' };
      }
      throw error;
    }
  }

  /**
   * 查询其他门店可调拨现货（排除当前下单门店，严格遵守跨店可见策略）。
   * 返回 Map<variantId, transferDto>。
   */
  async _buildTransferMap(variantIds, { scope = null, viewerStoreIds = [], storeId = null } = {}) {
    const uniqueVariantIds = [...new Set((variantIds || []).filter(Boolean))];
    const result = new Map();

    let visibilityResult = {};
    try {
      visibilityResult =
        (await this.storeInventoryService.resolveVisibleStoreInventory(uniqueVariantIds, {
          scope,
          viewerStoreIds,
          activeStoreId: storeId || null,
        })) || {};
    } catch (error) {
      if (isMissingTableError(error)) {
        visibilityResult = {};
      } else {
        throw error;
      }
    }

    for (const vid of uniqueVariantIds) {
      const mode = visibilityResult?.[vid]?.visibilityMode || 'off';
      result.set(vid, {
        visibilityMode: mode,
      });
    }

    if (uniqueVariantIds.length === 0) return result;

    // 排除门店集合：优先排除当前下单门店；未指定下单门店时排除查看者自有门店
    const excludedStoreIds = storeId
      ? [String(storeId)]
      : [...new Set((viewerStoreIds || []).filter(Boolean).map(String))];

    const balanceRows = [];
    try {
      for (let i = 0; i < uniqueVariantIds.length; i += JSON_CHUNK_SIZE) {
        const chunk = uniqueVariantIds.slice(i, i + JSON_CHUNK_SIZE);
        const excludeClause =
          excludedStoreIds.length > 0
            ? 'AND sib.store_id NOT IN (SELECT value FROM json_each(?))'
            : '';
        // 按变体分区取 Top-N 共享现货门店，避免全局 LIMIT 2000 被高库存变体挤占导致低库存变体截断；
        // 同步通过窗口聚合计算全网真实有货门店数与总可调拨件数（零额外扫表，避免 >10 家门店被截断误报）
        const stmt = this.db.prepare(
          `WITH ranked AS (
             SELECT sib.variant_id, sib.store_id, sib.on_hand,
                    st.name AS store_name, st.code AS store_code,
                    COUNT(*) OVER (PARTITION BY sib.variant_id) AS total_peer_store_count,
                    SUM(sib.on_hand) OVER (PARTITION BY sib.variant_id) AS total_peer_on_hand,
                    ROW_NUMBER() OVER (
                      PARTITION BY sib.variant_id
                      ORDER BY sib.on_hand DESC, st.sort_order ASC, st.name ASC, st.code ASC
                    ) AS rn
             FROM store_inventory_balances sib
             JOIN stores st ON st.id = sib.store_id
             WHERE st.is_active = 1
               AND st.has_local_inventory = 1
               AND st.share_inventory_to_peers = 1
               AND sib.on_hand > 0
               AND sib.variant_id IN (SELECT value FROM json_each(?))
               ${excludeClause}
           )
           SELECT variant_id, store_id, on_hand, store_name, store_code,
                  total_peer_store_count, total_peer_on_hand
           FROM ranked
           WHERE rn <= ${MAX_PEER_STORES_PER_LINE}
           ORDER BY variant_id ASC, rn ASC`
        );
        const bound =
          excludedStoreIds.length > 0
            ? stmt.bind(JSON.stringify(chunk), JSON.stringify(excludedStoreIds))
            : stmt.bind(JSON.stringify(chunk));
        const { results = [] } = await bound.all();
        balanceRows.push(...(results || []));
      }
    } catch (error) {
      if (isMissingTableError(error)) {
        return result;
      }
      throw error;
    }

    const buckets = new Map();
    for (const row of balanceRows) {
      if (!row?.variant_id || !row?.store_id) continue;
      if (!buckets.has(row.variant_id)) {
        buckets.set(row.variant_id, {
          stores: [],
          peerStoreCount: Math.max(0, Math.trunc(Number(row.total_peer_store_count) || 0)),
          totalAvailableQty: Math.max(0, Math.trunc(Number(row.total_peer_on_hand) || 0)),
        });
      }
      const bucket = buckets.get(row.variant_id);
      const onHand = Math.max(0, Math.trunc(Number(row.on_hand) || 0));
      if (bucket.stores.length < MAX_PEER_STORES_PER_LINE) {
        bucket.stores.push({
          storeId: row.store_id,
          storeName: row.store_name || row.store_code || row.store_id,
          storeCode: row.store_code || '',
          inStock: true,
          onHand,
        });
      }
    }

    for (const vid of uniqueVariantIds) {
      const base = result.get(vid) || { visibilityMode: 'off' };
      const mode = base.visibilityMode || 'off';
      const bucket = buckets.get(vid);
      const count = bucket?.peerStoreCount || 0;

      if (mode === 'off') {
        result.set(vid, {
          status: 'not_visible',
          visibilityMode: 'off',
          peerStoreCount: 0,
          totalAvailableQty: null,
          stores: [],
        });
        continue;
      }

      if (mode === 'availability_only') {
        // 仅显示有货门店，绝不泄露精确件数
        const stores = (bucket?.stores || []).map((st) => ({
          storeId: st.storeId,
          storeName: st.storeName,
          storeCode: st.storeCode,
          inStock: true,
          onHand: null,
        }));
        result.set(vid, {
          status: count > 0 ? 'available' : 'none',
          visibilityMode: 'availability_only',
          peerStoreCount: count,
          totalAvailableQty: null,
          stores,
        });
        continue;
      }

      result.set(vid, {
        status: count > 0 ? 'available' : 'none',
        visibilityMode: mode === 'exact_quantity' ? 'exact_quantity' : mode,
        peerStoreCount: count,
        totalAvailableQty: count > 0 ? bucket?.totalAvailableQty || 0 : 0,
        stores: count > 0 ? bucket?.stores || [] : [],
      });
    }

    return result;
  }

  /**
   * 核心评估入口：对草稿或订单行执行三项确定性检查。
   *
   * @param {{
   *   lines?: Array<Object>,
   *   storeId?: string|null,
   *   deadline?: string,
   *   scope?: Object|null,
   *   viewerStoreIds?: string[],
   * }} params
   */
  async evaluateLines({
    lines = [],
    storeId = null,
    deadline = '',
    scope = null,
    viewerStoreIds = [],
  } = {}) {
    const nowMs = this.now();
    const rawInputLines = Array.isArray(lines) ? lines : [];
    const inputCount = rawInputLines.length;
    const inputLines = rawInputLines.slice(0, MAX_PRECHECK_LINES).map((raw, idx) => {
      const variantId = raw?.variantId ?? raw?.variant_id ?? null;
      const productId = raw?.productId ?? raw?.product_id ?? null;
      const qty = Number(raw?.quantity ?? raw?.ordered_qty ?? raw?.orderedQuantity ?? 1);
      const normalizedQty = Number.isFinite(qty) && qty > 0 ? Math.max(1, Math.trunc(qty)) : 1;
      const displayStatus = raw?.displayStatus ?? raw?.display_status ?? null;
      return {
        lineKey: String(raw?.key || raw?.lineId || raw?.id || `line-${idx + 1}`),
        lineId: raw?.lineId || raw?.id || null,
        productId: productId || null,
        variantId: variantId || null,
        quantity: normalizedQty,
        name: raw?.name || raw?.snapshot_name || raw?.snapshotName || '',
        sku: raw?.sku || raw?.snapshot_sku || null,
        deadline: raw?.deadline || deadline || '',
        displayStatus,
        cancelled: displayStatus === 'cancelled',
        ...extractLineColorSize(raw || {}),
      };
    });

    const variantIds = [...new Set(inputLines.map((l) => l.variantId).filter(Boolean))];
    const variantMap = await this._loadVariants(variantIds);
    const isUsableVariant = (variant) =>
      Boolean(variant) && (!variant.status || variant.status === 'active');
    const activeVariantIds = variantIds.filter((vid) =>
      isUsableVariant(variantMap.get(vid))
    );
    const resolvedProductIds = [
      ...new Set(
        inputLines
          .map((l) => {
            const pv = l.variantId ? variantMap.get(l.variantId) : null;
            return pv?.product_id || l.productId;
          })
          .filter(Boolean)
      ),
    ];
    const [productLeadTimeMap, defaultLeadTime, transferMap] = await Promise.all([
      this._loadProductLeadTimes(resolvedProductIds),
      this._loadDefaultLeadTimeDays(),
      // 非活跃变体与不可售变体不提供跨店现货调拨线索
      this._buildTransferMap(activeVariantIds, { scope, viewerStoreIds, storeId }),
    ]);

    const resultLines = inputLines.map((line) => {
      const rawVariant = line.variantId ? variantMap.get(line.variantId) || null : null;
      const variant = isUsableVariant(rawVariant) ? rawVariant : null;
      const productId = variant?.product_id || line.productId || null;
      const specLeadTime = productId ? productLeadTimeMap.get(productId) : null;
      const leadTimeDays = specLeadTime || defaultLeadTime.days;
      const leadTimeSource = specLeadTime
        ? 'product_spec'
        : defaultLeadTime.source === 'setting'
          ? 'setting'
          : 'default';

      const deadlineRule = evaluateDeadlineRule({
        deadlineDate: line.deadline,
        leadTimeDays,
        leadTimeSource,
        nowMs,
        cancelled: line.cancelled,
      });

      let transfer;
      let quantityRule;
      if (line.cancelled) {
        transfer = {
          status: 'not_applicable',
          visibilityMode: 'off',
          peerStoreCount: 0,
          totalAvailableQty: null,
          stores: [],
        };
        quantityRule = {
          status: 'skipped',
          applicable: false,
          valid: null,
          moq: variant ? Number(variant.moq) : null,
          orderStep: variant ? Number(variant.order_step) : null,
          packSize: variant ? Number(variant.pack_size) : null,
          requestedQuantity: line.quantity,
          suggestedQuantity: null,
          reasonCode: 'CANCELLED_LINE',
          message: '订单行已取消，跳过数量约束校验',
        };
      } else if (!line.variantId) {
        transfer = {
          status: 'not_applicable',
          visibilityMode: 'off',
          peerStoreCount: 0,
          totalAvailableQty: null,
          stores: [],
        };
        quantityRule = {
          status: 'skipped',
          applicable: false,
          valid: null,
          moq: null,
          orderStep: null,
          packSize: null,
          requestedQuantity: line.quantity,
          suggestedQuantity: null,
          reasonCode: 'UNBOUND_LINE',
          message: '未绑定 SKU 规格，跳过 MOQ/步长/箱规校验',
        };
      } else if (!variant) {
        transfer = {
          status: 'not_applicable',
          visibilityMode: 'off',
          peerStoreCount: 0,
          totalAvailableQty: null,
          stores: [],
        };
        quantityRule = {
          status: 'skipped',
          applicable: false,
          valid: null,
          moq: null,
          orderStep: null,
          packSize: null,
          requestedQuantity: line.quantity,
          suggestedQuantity: null,
          reasonCode: 'VARIANT_NOT_FOUND',
          message: rawVariant
            ? '商品规格已停用或不可售，跳过 MOQ 校验与现货调拨建议'
            : '未找到对应商品规格，跳过 MOQ 校验',
        };
      } else {
        const moq = toPositiveIntOrNull(variant.moq) || 1;
        const orderStep = toPositiveIntOrNull(variant.order_step) || 1;
        const packSize = toPositiveIntOrNull(variant.pack_size) || 1;
        const check = validateOrderQuantity(line.quantity, { moq, orderStep, packSize });
        const suggested = check.suggestedQuantity;
        const feasible =
          suggested != null && validateOrderQuantity(suggested, { moq, orderStep, packSize }).valid;
        if (!check.valid && !feasible) {
          quantityRule = {
            status: 'warning',
            applicable: true,
            valid: false,
            moq,
            orderStep,
            packSize,
            requestedQuantity: line.quantity,
            suggestedQuantity: null,
            constraintsFeasible: false,
            reasonCode: 'MOQ_STEP_PACK_MISMATCH',
            message: 'MOQ/步长/箱规组合无整数解，请调整商品约束',
          };
        } else if (check.valid) {
          quantityRule = {
            status: 'ok',
            applicable: true,
            valid: true,
            moq,
            orderStep,
            packSize,
            requestedQuantity: line.quantity,
            suggestedQuantity: check.suggestedQuantity,
            constraintsFeasible: true,
            reasonCode: 'OK',
            message: `符合 MOQ ${moq} / 步长 ${orderStep} / 箱规 ${packSize} 约束`,
          };
        } else {
          quantityRule = {
            status: 'warning',
            applicable: true,
            valid: false,
            moq,
            orderStep,
            packSize,
            requestedQuantity: line.quantity,
            suggestedQuantity: suggested,
            constraintsFeasible: true,
            reasonCode: 'MOQ_STEP_PACK_MISMATCH',
            message: `需满足 MOQ ${moq}、步长 ${orderStep}、箱规 ${packSize} 倍数约束，建议调整为 ${suggested} 件`,
          };
        }

        const rawTransfer = transferMap.get(line.variantId) || {
          status: 'not_visible',
          visibilityMode: 'off',
          peerStoreCount: 0,
          totalAvailableQty: null,
          stores: [],
        };
        transfer = {
          status: rawTransfer.status,
          visibilityMode: rawTransfer.visibilityMode,
          peerStoreCount: rawTransfer.peerStoreCount,
          totalAvailableQty: rawTransfer.totalAvailableQty,
          stores: rawTransfer.stores || [],
        };
      }

      return {
        lineKey: line.lineKey,
        lineId: line.lineId,
        productId,
        variantId: line.variantId,
        sku: variant?.sku || line.sku || null,
        name: line.name || null,
        quantity: line.quantity,
        displayStatus: line.displayStatus,
        transfer,
        quantityRule,
        deadline: deadlineRule,
      };
    });

    let warningCount = 0;
    let redlineCount = 0;
    let moqWarningCount = 0;
    let deadlineWarningCount = 0;
    let transferableLineCount = 0;
    let checkedLines = 0;

    for (const line of resultLines) {
      if (line.displayStatus === 'cancelled') continue;
      if (line.transfer.status === 'available') transferableLineCount += 1;
      if (line.quantityRule.applicable) checkedLines += 1;
      if (line.quantityRule.status === 'warning') moqWarningCount += 1;
      if (line.deadline.status === 'warning' || line.deadline.status === 'redline') {
        deadlineWarningCount += 1;
      }
      if (line.deadline.status === 'redline') redlineCount += 1;
      if (
        line.quantityRule.status === 'warning' ||
        line.deadline.status === 'warning' ||
        line.deadline.status === 'redline'
      ) {
        warningCount += 1;
      }
    }

    const maxSeverity = redlineCount > 0 ? 'redline' : warningCount > 0 ? 'warning' : 'ok';

    return {
      summary: {
        totalLines: resultLines.length,
        totalInputLines: inputCount,
        truncated: inputCount > resultLines.length,
        checkedLines,
        warningCount,
        redlineCount,
        transferableLineCount,
        moqWarningCount,
        deadlineWarningCount,
        maxSeverity,
        hasWarnings: warningCount > 0,
      },
      defaultLeadTimeDays: defaultLeadTime.days,
      serverTime: nowMs,
      lines: resultLines,
    };
  }

  /**
   * 管理端审核复核：基于持久化的订单头与订单行做评估。
   */
  async evaluatePersistedOrder({ order = {}, lines = [], scope = null, viewerStoreIds = [] } = {}) {
    const currentData = parseJsonObject(order.current_data || order.currentData, {});
    const orderDeadline = order.deadline_date || currentData.deadline || '';
    const normalizedLines = (Array.isArray(lines) ? lines : []).map((row) => {
      const specs = parseJsonObject(row.snapshot_specs, {});
      return {
        id: row.id,
        lineId: row.id,
        key: row.id,
        productId: row.product_id || null,
        variantId: row.variant_id || null,
        quantity: Number(row.ordered_qty || 0) > 0 ? Number(row.ordered_qty) : 1,
        name: row.snapshot_name || '',
        sku: row.snapshot_sku || '',
        deadline: specs.deadline || orderDeadline,
        displayStatus: row.display_status || 'unprocured',
        color: specs.color || '',
        size: specs.size || '',
      };
    });

    return this.evaluateLines({
      lines: normalizedLines,
      storeId: order.store_id || order.storeId || null,
      deadline: orderDeadline,
      scope,
      viewerStoreIds,
    });
  }
}
