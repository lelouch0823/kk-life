/**
 * 订货总览仓库 (Goods Overview Repository)
 * ===================================
 *
 * 负责聚合各变体的分状态需求量，对比在库量与在途采购量计算真实净缺口。
 * 缺口口径唯一真源：shared/utils/inventory-gap.js（INV-03）。
 *   - grossShortage = MAX(totalDemand - onHand, 0)
 *   - shortage (netShortage) = MAX(totalDemand - onHand - inTransitQty, 0)
 */

import { buildVariantDisplayName } from '../lib/utils/variant-meta.js';
import { parseJsonArray, parseJsonObject } from '../api/utils/json.js';
import { computeInventoryGap } from '../../shared/utils/inventory-gap.js';

const SNAPSHOT_JOIN_SQL = `
  LEFT JOIN variant_snapshot_projection demand_snapshot
    ON demand_snapshot.variant_id = vdp.variant_id
`;

// 在途采购量（ordered / shipping 状态采购单的未收且未取消余量，按活跃需求变体集合下推过滤）
const IN_TRANSIT_PO_JOIN_SQL = `
  LEFT JOIN (
    SELECT
      poi.variant_id,
      COALESCE(SUM(MAX(COALESCE(poi.quantity, 0) - COALESCE(poi.received_qty, 0) - COALESCE(poi.cancelled_qty, 0), 0)), 0) AS in_transit_qty
    FROM purchase_order_items poi
    JOIN purchase_orders po ON po.id = poi.po_id
    WHERE poi.variant_id IS NOT NULL
      AND poi.variant_id IN (SELECT variant_id FROM active_demand)
      AND po.status IN ('ordered', 'shipping')
    GROUP BY poi.variant_id
  ) po_transit ON po_transit.variant_id = vdp.variant_id
`;

// 到岸成本只统计真实发生采购的行——排除未收货与已取消采购单的明细，并按活跃需求变体下推过滤
const COST_JOIN_SQL = `
  LEFT JOIN (
    SELECT
      poi.variant_id,
      AVG(poi.unit_cost) AS avg_unit_cost,
      AVG(poi.allocated_freight) AS avg_freight,
      AVG(poi.allocated_tariff) AS avg_tariff
    FROM purchase_order_items poi
    JOIN purchase_orders po ON po.id = poi.po_id
    WHERE poi.variant_id IS NOT NULL
      AND poi.variant_id IN (SELECT variant_id FROM active_demand)
      AND poi.received_qty > 0
      AND po.status NOT IN ('cancelled')
    GROUP BY poi.variant_id
  ) pc ON pc.variant_id = vdp.variant_id
`;

function buildDemandIdentitySql() {
  return `
    COALESCE(demand_snapshot.product_id, pv.product_id) AS product_id,
    MAX(p.product_code) AS product_code,
    MAX(pv.variant_code) AS variant_code,
    COALESCE(
      MAX(demand_snapshot.snapshot_name),
      MAX(p.name),
      '-'
    ) AS name,
    COALESCE(
      MAX(demand_snapshot.snapshot_sku),
      MAX(pv.sku),
      MAX(p.spu),
      '-'
    ) AS sku,
    COALESCE(
      MAX(demand_snapshot.snapshot_brand),
      MAX(p.brand),
      MAX(demand_snapshot.current_brand),
      MAX(demand_snapshot.original_brand),
      '-'
    ) AS brand,
    COALESCE(
      MAX(demand_snapshot.snapshot_category),
      MAX(p.category),
      MAX(demand_snapshot.current_category),
      MAX(demand_snapshot.original_category),
      '-'
    ) AS category
  `;
}

function buildInventorySql() {
  return `
    MAX(COALESCE(ib.on_hand, pv.stock_quantity, 0)) AS stock_quantity,
    MAX(COALESCE(ib.on_hand, pv.stock_quantity, 0)) AS on_hand,
    MAX(COALESCE(ib.reserved, 0)) AS reserved,
    MAX(COALESCE(ib.available, COALESCE(pv.stock_quantity, 0))) AS available,
    MAX(COALESCE(pv.alert_threshold, 10)) AS alert_threshold
  `;
}

// 列表行数上限：请求无分页参数，硬上限防御极端目录规模下的无界响应
export const GOODS_OVERVIEW_MAX_ROWS = 2000;

export class GoodsOverviewRepository {
  constructor(db) {
    this.db = db;
  }

  _mapItem(row) {
    const images = parseJsonArray(row.images, []);
    const variantOptions = parseJsonObject(row.variant_options, {});

    const avgUnitCost = row.avg_unit_cost || 0;
    const avgFreight = row.avg_freight || 0;
    const avgTariff = row.avg_tariff || 0;
    const variantLabel = buildVariantDisplayName(variantOptions);

    const onHand = Number(row.on_hand ?? row.stock_quantity ?? 0) || 0;
    const reserved = Number(row.reserved ?? 0) || 0;
    const totalDemand = Number(row.total_demand ?? 0) || 0;
    const inTransitQty = Math.max(0, Number(row.in_transit_qty ?? 0) || 0);
    const gap = computeInventoryGap({
      onHand,
      reserved,
      totalDemand,
      inTransitQty,
    });

    return {
      id: row.id,
      variantId: row.id,
      productId: row.product_id,
      productCode: row.product_code || null,
      variantCode: row.variant_code || null,
      name: row.name,
      sku: row.sku,
      variantLabel,
      brand: row.brand || '',
      category: row.category || '',
      stockQuantity: gap.onHand,
      reservedQuantity: gap.reserved,
      availableQuantity: row.available != null ? Number(row.available) : gap.available,
      alertThreshold: row.alert_threshold ?? 10,
      images,
      confirmedQty: row.confirmed_qty,
      productionQty: row.production_qty,
      shippingQty: row.shipping_qty,
      arrivedQty: row.arrived_qty,
      totalDemand: gap.totalDemand,
      inTransitQty: gap.inTransitQty,
      grossShortage: gap.grossShortage,
      orderCount: row.order_count,
      orderIds: row.order_ids ? String(row.order_ids).split(',').filter(Boolean) : [],
      shortage: gap.shortage,
      avgUnitCost: Math.round(avgUnitCost * 100) / 100,
      avgFreight: Math.round(avgFreight * 100) / 100,
      avgTariff: Math.round(avgTariff * 100) / 100,
      landedCost: Math.round((avgUnitCost + avgFreight + avgTariff) * 100) / 100,
    };
  }

  async getList(filters = {}) {
    const { category, brand, shortageOnly, sort = 'shortage' } = filters;
    const bindParams = [];
    let whereClause = 'vdp.total_demand > 0';

    if (category) {
      whereClause += ` AND COALESCE(
        demand_snapshot.snapshot_category,
        p.category,
        demand_snapshot.current_category,
        demand_snapshot.original_category
      ) = ?`;
      bindParams.push(category);
    }

    if (brand) {
      whereClause += ` AND COALESCE(
        demand_snapshot.snapshot_brand,
        p.brand,
        demand_snapshot.current_brand,
        demand_snapshot.original_brand
      ) = ?`;
      bindParams.push(brand);
    }

    let orderBy;
    switch (sort) {
      case 'demand':
        orderBy = 'total_demand DESC, shortage DESC';
        break;
      case 'name':
        orderBy = 'name ASC, sku ASC';
        break;
      case 'cost':
        orderBy =
          '(COALESCE(pc.avg_unit_cost, 0) + COALESCE(pc.avg_freight, 0) + COALESCE(pc.avg_tariff, 0)) DESC, shortage DESC';
        break;
      case 'shortage':
      default:
        orderBy = 'shortage DESC, total_demand DESC';
        break;
    }

    const havingClause = shortageOnly ? 'HAVING shortage > 0' : 'HAVING total_demand > 0';
    const paginated = filters.limit !== undefined || filters.page !== undefined;
    const rawPage = Number.parseInt(String(filters.page ?? '1'), 10);
    const rawLimit = Number.parseInt(String(filters.limit ?? '10'), 10);
    const safePage = Number.isFinite(rawPage) && rawPage > 0 ? Math.min(50, rawPage) : 1;
    const safeLimit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(GOODS_OVERVIEW_MAX_ROWS, rawLimit)
        : GOODS_OVERVIEW_MAX_ROWS;
    const offset = Math.min(GOODS_OVERVIEW_MAX_ROWS, (safePage - 1) * safeLimit);
    const baseSelectSql = `
      WITH active_demand AS MATERIALIZED (
        SELECT *
        FROM variant_demand_projection
        WHERE total_demand > 0
      )
      SELECT
        vdp.variant_id AS id,
        ${buildDemandIdentitySql()},
        ${buildInventorySql()},
        COALESCE(MAX(demand_snapshot.snapshot_specs), MAX(pv.options_values), '{}') AS variant_options,
        CASE
          WHEN MAX(demand_snapshot.snapshot_image) IS NOT NULL THEN json_array(MAX(demand_snapshot.snapshot_image))
          WHEN MAX(fv.storage_key) IS NOT NULL THEN json_array(MAX(fv.storage_key))
          ELSE MAX(p.images)
        END AS images,
        vdp.confirmed_qty,
        vdp.production_qty,
        vdp.shipping_qty,
        vdp.arrived_qty,
        vdp.total_demand,
        COALESCE(MAX(po_transit.in_transit_qty), 0) AS in_transit_qty,
        vdp.order_count,
        vdp.order_ids,
        MAX(vdp.total_demand - COALESCE(MAX(COALESCE(ib.on_hand, pv.stock_quantity, 0)), 0), 0) AS gross_shortage,
        MAX(
          vdp.total_demand
          - COALESCE(MAX(COALESCE(ib.on_hand, pv.stock_quantity, 0)), 0)
          - COALESCE(MAX(po_transit.in_transit_qty), 0),
          0
        ) AS shortage,
        COALESCE(pc.avg_unit_cost, 0) AS avg_unit_cost,
        COALESCE(pc.avg_freight, 0) AS avg_freight,
        COALESCE(pc.avg_tariff, 0) AS avg_tariff
      FROM active_demand vdp
      ${SNAPSHOT_JOIN_SQL}
      LEFT JOIN product_variants pv ON pv.id = vdp.variant_id
      LEFT JOIN products p ON p.id = COALESCE(pv.product_id, demand_snapshot.product_id)
      LEFT JOIN inventory_balances ib ON ib.variant_id = vdp.variant_id
      LEFT JOIN files fv ON fv.id = pv.image_id AND fv.is_deleted = 0
      ${IN_TRANSIT_PO_JOIN_SQL}
      ${COST_JOIN_SQL}
      WHERE ${whereClause}
      GROUP BY vdp.variant_id
      ${havingClause}
    `;

    if (!paginated) {
      const { results } = await this.db
        .prepare(`${baseSelectSql} ORDER BY ${orderBy} LIMIT ?`)
        .bind(...bindParams, GOODS_OVERVIEW_MAX_ROWS)
        .all();
      if ((results || []).length >= GOODS_OVERVIEW_MAX_ROWS) {
        console.warn(
          `[GoodsOverview] result capped at ${GOODS_OVERVIEW_MAX_ROWS} rows — consider pagination`
        );
      }
      return (results || []).map((row) => this._mapItem(row));
    }

    const effectiveLimit = Math.max(
      1,
      Math.min(safeLimit, GOODS_OVERVIEW_MAX_ROWS - offset || safeLimit)
    );
    const [countRow, { results = [] } = {}] = await Promise.all([
      this.db
        .prepare(`SELECT COUNT(*) AS total FROM (${baseSelectSql})`)
        .bind(...bindParams)
        .first(),
      offset >= GOODS_OVERVIEW_MAX_ROWS
        ? Promise.resolve({ results: [] })
        : this.db
            .prepare(`${baseSelectSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
            .bind(...bindParams, effectiveLimit, offset)
            .all(),
    ]);

    return {
      items: (results || []).map((row) => this._mapItem(row)),
      total: Number(countRow?.total || 0),
      page: safePage,
      limit: safeLimit,
    };
  }

  async getAvailableFilters() {
    const categorySql = `
      SELECT DISTINCT COALESCE(
        demand_snapshot.snapshot_category,
        p.category,
        demand_snapshot.current_category,
        demand_snapshot.original_category
      ) as category
      FROM variant_demand_projection vdp
      ${SNAPSHOT_JOIN_SQL}
      LEFT JOIN product_variants pv ON pv.id = vdp.variant_id
      LEFT JOIN products p ON p.id = COALESCE(pv.product_id, demand_snapshot.product_id)
      WHERE vdp.total_demand > 0
        AND COALESCE(
          demand_snapshot.snapshot_category,
          p.category,
          demand_snapshot.current_category,
          demand_snapshot.original_category
        ) IS NOT NULL
        AND COALESCE(
          demand_snapshot.snapshot_category,
          p.category,
          demand_snapshot.current_category,
          demand_snapshot.original_category
        ) != ''
      ORDER BY category
    `;
    const brandSql = `
      SELECT DISTINCT COALESCE(
        demand_snapshot.snapshot_brand,
        p.brand,
        demand_snapshot.current_brand,
        demand_snapshot.original_brand
      ) as brand
      FROM variant_demand_projection vdp
      ${SNAPSHOT_JOIN_SQL}
      LEFT JOIN product_variants pv ON pv.id = vdp.variant_id
      LEFT JOIN products p ON p.id = COALESCE(pv.product_id, demand_snapshot.product_id)
      WHERE vdp.total_demand > 0
        AND COALESCE(
          demand_snapshot.snapshot_brand,
          p.brand,
          demand_snapshot.current_brand,
          demand_snapshot.original_brand
        ) IS NOT NULL
        AND COALESCE(
          demand_snapshot.snapshot_brand,
          p.brand,
          demand_snapshot.current_brand,
          demand_snapshot.original_brand
        ) != ''
      ORDER BY brand
    `;

    const [{ results: categories }, { results: brands }] = await Promise.all([
      this.db.prepare(categorySql).bind().all(),
      this.db.prepare(brandSql).bind().all(),
    ]);

    return {
      categories: (categories || []).map((row) => row.category).filter(Boolean),
      brands: (brands || []).map((row) => row.brand).filter(Boolean),
    };
  }

  async getSummary() {
    const statusOrderStmt = this.db.prepare(
      `
        SELECT
          o.status AS status,
          COUNT(DISTINCT o.id) AS order_count
        FROM orders o
        JOIN order_lines ol ON ol.order_id = o.id
        WHERE o.archived_at IS NULL
          AND o.status IN ('confirmed', 'production', 'shipping', 'arrived')
          AND ol.variant_id IS NOT NULL
          AND MAX(ol.ordered_qty - ol.cancelled_qty - ol.shipped_qty, 0) > 0
        GROUP BY o.status
      `
    );

    const [mainResult, shortageResult, statusOrdersResult] = await Promise.all([
      this.db
        .prepare(
          `
        SELECT
          COUNT(DISTINCT CASE WHEN vdp.total_demand > 0 THEN vdp.variant_id END) AS total_products,
          COALESCE(SUM(vdp.total_demand), 0) AS total_demand,
          COUNT(DISTINCT CASE WHEN vdp.confirmed_qty > 0 THEN vdp.variant_id END) AS confirmed_products,
          COUNT(DISTINCT CASE WHEN vdp.production_qty > 0 THEN vdp.variant_id END) AS production_products,
          COUNT(DISTINCT CASE WHEN vdp.shipping_qty > 0 THEN vdp.variant_id END) AS shipping_products,
          COUNT(DISTINCT CASE WHEN vdp.arrived_qty > 0 THEN vdp.variant_id END) AS arrived_products,
          COALESCE(SUM(vdp.confirmed_qty), 0) AS confirmed_qty,
          COALESCE(SUM(vdp.production_qty), 0) AS production_qty,
          COALESCE(SUM(vdp.shipping_qty), 0) AS shipping_qty,
          COALESCE(SUM(vdp.arrived_qty), 0) AS arrived_qty
        FROM variant_demand_projection vdp
        WHERE vdp.total_demand > 0
      `
        )
        .bind()
        .all(),
      this.db
        .prepare(
          `
        SELECT COUNT(*) AS count FROM (
          WITH active_demand AS MATERIALIZED (
            SELECT variant_id, total_demand
            FROM variant_demand_projection
            WHERE total_demand > 0
          )
          SELECT
            vdp.variant_id,
            MAX(
              vdp.total_demand
              - COALESCE(MAX(COALESCE(ib.on_hand, pv.stock_quantity, 0)), 0)
              - COALESCE(MAX(po_transit.in_transit_qty), 0),
              0
            ) AS shortage
          FROM active_demand vdp
          LEFT JOIN product_variants pv ON pv.id = vdp.variant_id
          LEFT JOIN inventory_balances ib ON ib.variant_id = vdp.variant_id
          ${IN_TRANSIT_PO_JOIN_SQL}
          GROUP BY vdp.variant_id
          HAVING shortage > 0
        )
      `
        )
        .bind()
        .all(),
      statusOrderStmt?.bind ? statusOrderStmt.bind().all() : Promise.resolve({ results: null }),
    ]);

    const row = mainResult?.results?.[0] || {};
    const statusCountMap = new Map();
    const hasExactStatusCounts = Array.isArray(statusOrdersResult?.results);
    if (hasExactStatusCounts) {
      for (const entry of statusOrdersResult.results) {
        if (entry?.status) {
          statusCountMap.set(entry.status, Number(entry.order_count || 0));
        }
      }
    }

    const resolveOrderCount = (status, fallback) =>
      hasExactStatusCounts ? statusCountMap.get(status) || 0 : Number(fallback || 0);

    return {
      totalProducts: row.total_products || 0,
      totalDemand: row.total_demand || 0,
      shortageCount: shortageResult?.results?.[0]?.count || 0,
      byStatus: {
        confirmed: {
          products: row.confirmed_products || 0,
          count: resolveOrderCount('confirmed', row.confirmed_orders),
          qty: row.confirmed_qty || 0,
        },
        production: {
          products: row.production_products || 0,
          count: resolveOrderCount('production', row.production_orders),
          qty: row.production_qty || 0,
        },
        shipping: {
          products: row.shipping_products || 0,
          count: resolveOrderCount('shipping', row.shipping_orders),
          qty: row.shipping_qty || 0,
        },
        arrived: {
          products: row.arrived_products || 0,
          count: resolveOrderCount('arrived', row.arrived_orders),
          qty: row.arrived_qty || 0,
        },
      },
    };
  }
}
