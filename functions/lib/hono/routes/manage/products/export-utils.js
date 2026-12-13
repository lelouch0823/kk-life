export const PRODUCT_EXPORT_FILTER_KEYS = Object.freeze([
    'search',
    'status',
    'brand',
    'category',
    'hasStock',
    'sortBy',
    'sortOrder',
]);
export const EXPORT_COLUMNS = [
    { key: 'product_id', label: 'Product ID', group: 'Product', width: 22 },
    { key: 'product_name', label: 'Product Name', group: 'Product', width: 20 },
    { key: 'spu', label: 'SPU', group: 'Product', width: 14 },
    { key: 'product_code', label: 'Product Code', group: 'Product', width: 16 },
    { key: 'category', label: 'Category', group: 'Product', width: 14 },
    { key: 'brand', label: 'Brand', group: 'Product', width: 12 },
    { key: 'series', label: 'Series', group: 'Product', width: 12 },
    { key: 'currency', label: 'Currency', group: 'Product', width: 10 },
    { key: 'product_status', label: 'Product Status', group: 'Product', width: 14 },
    { key: 'description', label: 'Description', group: 'Product', width: 24 },
    { key: 'product_created_at', label: 'Product Created At', group: 'Product', width: 20 },
    { key: 'product_updated_at', label: 'Product Updated At', group: 'Product', width: 20 },
    { key: 'variant_id', label: 'Variant ID', group: 'Variant', width: 22 },
    { key: 'sku', label: 'SKU', group: 'Variant', width: 14 },
    { key: 'variant_code', label: 'Variant Code', group: 'Variant', width: 16 },
    { key: 'barcode', label: 'Barcode', group: 'Variant', width: 16 },
    { key: 'supplier_sku', label: 'Supplier SKU', group: 'Variant', width: 16 },
    { key: 'variant_status', label: 'Variant Status', group: 'Variant', width: 14 },
    { key: 'color', label: 'Color', group: 'Variant', width: 12 },
    { key: 'size', label: 'Size', group: 'Variant', width: 12 },
    { key: 'material', label: 'Material', group: 'Variant', width: 12 },
    { key: 'options_json', label: 'Options JSON', group: 'Variant', width: 22 },
    { key: 'image_id', label: 'Image ID', group: 'Variant', width: 22 },
    { key: 'price', label: 'Price', group: 'Pricing & Stock', width: 12, type: 'number' },
    { key: 'cost_price', label: 'Cost Price', group: 'Pricing & Stock', width: 12, type: 'number' },
    { key: 'stock_quantity', label: 'Stock Qty', group: 'Pricing & Stock', width: 10, type: 'number' },
    { key: 'alert_threshold', label: 'Alert Threshold', group: 'Pricing & Stock', width: 12, type: 'number' },
    { key: 'moq', label: 'MOQ', group: 'Pricing & Stock', width: 10, type: 'number' },
    { key: 'pack_size', label: 'Pack Size', group: 'Pricing & Stock', width: 10, type: 'number' },
    { key: 'order_step', label: 'Order Step', group: 'Pricing & Stock', width: 10, type: 'number' },
    { key: 'stock_flag', label: 'Stock Flag', group: 'Pricing & Stock', width: 14 },
    { key: 'variant_created_at', label: 'Variant Created At', group: 'Status & Time', width: 20 },
    { key: 'variant_updated_at', label: 'Variant Updated At', group: 'Status & Time', width: 20 },
];
const normalizeOptions = (value) => {
    const options = value && typeof value === 'object' ? value : {};
    return Object.fromEntries(Object.entries(options).map(([k, v]) => [String(k || '').toLowerCase(), String(v ?? '')]));
};
const COLOR_LABELS = new Set(['color', '颜色', '顏色']);
const SIZE_LABELS = new Set(['size', '尺寸', '尺码', '尺碼']);
const MATERIAL_LABELS = new Set(['material', '材质', '材質']);
const normalizeLabel = (value) => String(value || '').trim().toLowerCase();
const resolveMappedOptionColumns = (product, variant) => {
    const rawOptions = variant?.options_values && typeof variant.options_values === 'object'
        ? variant.options_values
        : {};
    const dimensionMap = product?.dimension_map && typeof product.dimension_map === 'object'
        ? product.dimension_map
        : {};
    let color = '';
    let size = '';
    let material = '';
    for (const [rawKey, rawValue] of Object.entries(rawOptions)) {
        const value = String(rawValue ?? '').trim();
        if (!value)
            continue;
        const resolvedLabel = normalizeLabel(dimensionMap[rawKey] || rawKey);
        if (!color && COLOR_LABELS.has(resolvedLabel)) {
            color = value;
            continue;
        }
        if (!size && SIZE_LABELS.has(resolvedLabel)) {
            size = value;
            continue;
        }
        if (!material && MATERIAL_LABELS.has(resolvedLabel)) {
            material = value;
        }
    }
    return { color, size, material };
};
const formatDate = (timestamp) => {
    if (!timestamp)
        return '';
    const date = new Date(Number(timestamp));
    if (Number.isNaN(date.getTime()))
        return '';
    return date.toISOString();
};
const toNumericOrEmpty = (value) => {
    if (value === null || value === undefined || value === '')
        return '';
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : '';
};
const resolveProjectedStock = ({ available_quantity, available, on_hand, stock_quantity }) => {
    if (available_quantity !== undefined && available_quantity !== null && available_quantity !== '') {
        return Number(available_quantity) || 0;
    }
    if (available !== undefined && available !== null && available !== '') {
        return Number(available) || 0;
    }
    if (on_hand !== undefined && on_hand !== null && on_hand !== '') {
        return Number(on_hand) || 0;
    }
    return Number(stock_quantity || 0) || 0;
};
const resolveStockFlag = (variant) => {
    const stock = resolveProjectedStock(variant || {});
    const alert = Number(variant?.alert_threshold || 0);
    if (stock <= 0)
        return 'OUT_OF_STOCK';
    if (alert > 0 && stock <= alert)
        return 'LOW_STOCK';
    return 'NORMAL';
};
const normalizeVariantStatus = (variant) => String(variant?.status || '').trim().toLowerCase();
const neutralizeSpreadsheetFormula = (value) => {
    const normalized = value === null || value === undefined ? '' : String(value);
    // CAT-14: 防御前导 \t / \r / 空白 + 公式前缀绕过 CSV 注入
    return /^[\t\r]|^[\s\t\r]*[=+\-@]/.test(normalized) ? `'${normalized}` : normalized;
};
const variantMatchesExportFilters = (variant, filters = {}) => {
    const normalizedStatus = String(filters?.status || '').trim().toLowerCase();
    const normalizedHasStock = String(filters?.hasStock || '').trim().toLowerCase();
    if (!variant) {
        return !normalizedStatus && !normalizedHasStock;
    }
    if (normalizedStatus && normalizeVariantStatus(variant) !== normalizedStatus) {
        return false;
    }
    const projectedStock = resolveProjectedStock(variant || {});
    if (normalizedHasStock === 'in_stock' && projectedStock <= 0) {
        return false;
    }
    if (normalizedHasStock === 'out_of_stock' && projectedStock > 0) {
        return false;
    }
    return true;
};
export const normalizeProductExportFilters = (scope = 'all', filters = {}) => {
    const normalized = Object.fromEntries(PRODUCT_EXPORT_FILTER_KEYS.map((key) => [key, String(filters?.[key] || '').trim()]));
    if (scope !== 'filtered') {
        return Object.fromEntries(PRODUCT_EXPORT_FILTER_KEYS.map((key) => [key, '']));
    }
    return normalized;
};
export const flattenProductsToVariantRows = (products = [], filters = {}) => {
    const rows = [];
    for (const product of products) {
        const variants = Array.isArray(product?.variants) ? product.variants : [];
        const productVariants = variants.length > 0
            ? variants.filter((variant) => variantMatchesExportFilters(variant, filters))
            : [null].filter((variant) => variantMatchesExportFilters(variant, filters));
        if (Array.isArray(product?.variants) && product.variants.length > 0 && productVariants.length === 0) {
            continue;
        }
        for (const variant of productVariants) {
            const options = normalizeOptions(variant?.options_values || {});
            const mappedColumns = resolveMappedOptionColumns(product, variant);
            const row = {
                product_id: product?.id || '',
                product_name: product?.name || '',
                spu: product?.spu || '',
                product_code: product?.product_code || '',
                category: product?.category || '',
                brand: product?.brand || '',
                series: product?.series || '',
                currency: product?.currency || 'CNY',
                product_status: product?.status || '',
                description: product?.description || '',
                product_created_at: formatDate(product?.created_at),
                product_updated_at: formatDate(product?.updated_at),
                variant_id: variant?.id || '',
                sku: variant?.sku || '',
                variant_code: variant?.variant_code || '',
                barcode: variant?.barcode || '',
                supplier_sku: variant?.supplier_sku || '',
                variant_status: variant?.status || '',
                color: mappedColumns.color || options.color || '',
                size: mappedColumns.size || options.size || '',
                material: mappedColumns.material || options.material || '',
                options_json: JSON.stringify(variant?.options_values || {}),
                image_id: variant?.image_id || variant?.primaryImage || '',
                price: toNumericOrEmpty(variant?.price),
                cost_price: toNumericOrEmpty(variant?.cost_price),
                stock_quantity: toNumericOrEmpty(resolveProjectedStock(variant || {})),
                alert_threshold: toNumericOrEmpty(variant?.alert_threshold),
                moq: toNumericOrEmpty(variant?.moq),
                pack_size: toNumericOrEmpty(variant?.pack_size),
                order_step: toNumericOrEmpty(variant?.order_step),
                stock_flag: resolveStockFlag(variant || {}),
                variant_created_at: formatDate(variant?.created_at),
                variant_updated_at: formatDate(variant?.updated_at),
            };
            rows.push(row);
        }
    }
    return rows;
};
export const buildCsvContent = (rows = [], columns = EXPORT_COLUMNS) => {
    const escapeCell = (value) => {
        const str = neutralizeSpreadsheetFormula(value);
        const escaped = str.replace(/"/g, '""');
        if (
            escaped.includes(',') ||
            escaped.includes('"') ||
            escaped.includes('\n') ||
            escaped.includes('\r')
        ) {
            return `"${escaped}"`;
        }
        return escaped;
    };
    const header = columns.map((col) => escapeCell(col.label)).join(',');
    const body = rows
        .map((row) => columns.map((col) => escapeCell(row[col.key])).join(','))
        .join('\n');
    return `\ufeff${header}\n${body}`;
};
const buildGroupHeaderRow = (columns, style) => {
    const row = new Array(columns.length).fill(null);
    let start = 0;
    while (start < columns.length) {
        const group = columns[start].group;
        let end = start;
        while (end + 1 < columns.length && columns[end + 1].group === group) {
            end += 1;
        }
        const span = end - start + 1;
        row[start] = {
            value: group,
            type: String,
            ...style,
            ...(span > 1 ? { columnSpan: span } : {}),
        };
        start = end + 1;
    }
    return row;
};
export const buildExcelWorkbook = async (rows = [], columns = EXPORT_COLUMNS, meta = {}) => {
    const generatedAt = meta.generatedAt || new Date().toISOString();
    const scopeLabel = meta.scopeLabel || 'All products';
    const filtersLabel = meta.filtersLabel || '-';
    const colCount = Math.max(columns.length, 1);

    const titleStyle = {
        fontWeight: 'bold',
        textColor: '#FFFFFF',
        fontSize: 14,
        backgroundColor: '#0F172A',
        align: 'left',
        alignVertical: 'center',
    };
    const metaStyle = {
        textColor: '#334155',
        fontSize: 10,
        backgroundColor: '#E2E8F0',
        align: 'left',
        alignVertical: 'center',
    };
    const groupHeaderStyle = {
        fontWeight: 'bold',
        textColor: '#FFFFFF',
        backgroundColor: '#1E40AF',
        align: 'center',
        alignVertical: 'center',
        borderColor: '#CBD5E1',
        borderStyle: 'thin',
    };
    const fieldHeaderStyle = {
        fontWeight: 'bold',
        textColor: '#1E3A8A',
        backgroundColor: '#E2E8F0',
        align: 'center',
        alignVertical: 'center',
        wrap: true,
        borderColor: '#CBD5E1',
        borderStyle: 'thin',
    };
    const baseDataStyle = {
        alignVertical: 'center',
        borderColor: '#E2E8F0',
        borderStyle: 'thin',
    };
    const zebraStyle = {
        ...baseDataStyle,
        backgroundColor: '#F8FAFC',
    };
    const lowStockStyle = {
        ...baseDataStyle,
        backgroundColor: '#FEF3C7',
        textColor: '#92400E',
        fontWeight: 'bold',
    };
    const outOfStockStyle = {
        ...baseDataStyle,
        backgroundColor: '#FEE2E2',
        textColor: '#991B1B',
        fontWeight: 'bold',
    };

    const titleRow = new Array(colCount).fill(null);
    titleRow[0] = {
        value: `Product Variant Export Report (${rows.length} rows)`,
        type: String,
        ...titleStyle,
        ...(colCount > 1 ? { columnSpan: colCount } : {}),
    };

    const metaRow = new Array(colCount).fill(null);
    metaRow[0] = {
        value: `Generated At: ${generatedAt} | Scope: ${scopeLabel} | Filters: ${filtersLabel}`,
        type: String,
        ...metaStyle,
        ...(colCount > 1 ? { columnSpan: colCount } : {}),
    };

    const groupHeaderRow = buildGroupHeaderRow(columns, groupHeaderStyle);
    const fieldHeaderRow = columns.map((col) => ({
        value: col.label,
        type: String,
        ...fieldHeaderStyle,
    }));

    const stockFlagIndex = columns.findIndex((col) => col.key === 'stock_flag');
    const dataRows = rows.map((row, dataIndex) => {
        const stockFlag = row?.stock_flag || '';
        const evenRow = dataIndex % 2 === 1;
        return columns.map((col, colIndex) => {
            let cellStyle = evenRow ? zebraStyle : baseDataStyle;
            if (stockFlag === 'OUT_OF_STOCK' && colIndex === stockFlagIndex) {
                cellStyle = outOfStockStyle;
            } else if (stockFlag === 'LOW_STOCK' && colIndex === stockFlagIndex) {
                cellStyle = lowStockStyle;
            }

            const rawValue = row[col.key];
            if (col.type === 'number' && typeof rawValue === 'number' && Number.isFinite(rawValue)) {
                return {
                    value: rawValue,
                    type: Number,
                    format: '0.00',
                    ...cellStyle,
                };
            }
            return {
                value: rawValue === null || rawValue === undefined ? '' : String(rawValue),
                type: String,
                ...cellStyle,
            };
        });
    });

    const sheetData = [titleRow, metaRow, groupHeaderRow, fieldHeaderRow, ...dataRows];
    const sheetOptions = {
        sheet: 'Product Variants',
        columns: columns.map((col) => ({ width: col.width || 14 })),
        stickyRowsCount: 4,
    };

    return {
        sheetName: 'Product Variants',
        sheetData,
        sheetOptions,
    };
};
export const exportExcelBuffer = async (workbook) => {
    const { default: writeXlsxFile } = await import('write-excel-file/universal-single-thread');
    return writeXlsxFile(workbook.sheetData, workbook.sheetOptions).toArrayBuffer();
};
