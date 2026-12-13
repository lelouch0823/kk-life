import type { FileContent, Row, SheetOptions } from 'write-excel-file/universal-single-thread';
import { triggerBlobDownload as triggerSafeBlobDownload } from '@/utils/download';

export interface SpreadsheetFileLike {
  name: string;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export interface SimpleExcelOptions {
  sheetName: string;
  columnWidths?: number[];
  stickyRowsCount?: number;
}

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * 统一电子表格公式注入中和（CSV / XLSX 通用）
 * 覆盖以 `=`, `+`, `-`, `@`, `\t`, `\r` 开头（含前导空白）的危险文本
 */
export function neutralizeSpreadsheetFormula(value: unknown): string {
  const normalized = value === null || value === undefined ? '' : String(value);
  if (!normalized) return '';
  return /^[\s\t\r]*[=+\-@\t\r]/.test(normalized) ? `'${normalized}` : normalized;
}

/**
 * 标准 RFC 4180 CSV 解析器（兼容 UTF-8 BOM、引号内逗号/换行与双引号转义）
 */
export function parseCsvRows(content: string): string[][] {
  const normalized = content.replace(/^\uFEFF/, '');
  if (!normalized.trim()) {
    return [];
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];

    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      if (normalized[i + 1] === '\n') {
        i += 1;
      }
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  while (
    rows.length > 0 &&
    rows[rows.length - 1].every((value) => value === '')
  ) {
    rows.pop();
  }

  return rows;
}

function normalizeCellValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return '';
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  }
  return value;
}

/**
 * 解析上传的 .xlsx / .csv 文件为二维数组（第 0 行为表头）
 */
export async function parseSpreadsheetFile(
  file: SpreadsheetFileLike
): Promise<unknown[][]> {
  const lowerName = String(file?.name || '').toLowerCase();

  if (lowerName.endsWith('.xls')) {
    throw new Error('Legacy .xls format is not supported. Please save as .xlsx or .csv.');
  }

  if (!lowerName.endsWith('.xlsx') && !lowerName.endsWith('.csv')) {
    throw new Error('Only .xlsx or .csv files are supported.');
  }

  const buffer = await file.arrayBuffer();

  if (lowerName.endsWith('.csv')) {
    const text = new TextDecoder('utf-8').decode(buffer);
    return parseCsvRows(text);
  }

  const { readSheet } = await import('read-excel-file/universal-single-thread');
  const rows = await readSheet(buffer);
  return rows.map((row) => row.map((cell) => normalizeCellValue(cell)));
}

/**
 * 将 write-excel-file 的数据结构序列化为 ArrayBuffer
 */
export async function writeExcelArrayBuffer(
  sheetData: Row[],
  sheetOptions: SheetOptions<FileContent> = {}
): Promise<ArrayBuffer> {
  const { default: writeXlsxFile } = await import(
    'write-excel-file/universal-single-thread'
  );
  return writeXlsxFile(sheetData, sheetOptions).toArrayBuffer();
}

/**
 * 构建简单二维表的 .xlsx Blob（如模板导出）
 */
export async function writeSimpleExcelBlob(
  rows: unknown[][],
  options: SimpleExcelOptions
): Promise<Blob> {
  const sheetData: Row[] = rows.map((row, rowIndex) =>
    row.map((value) => {
      const isHeader = rowIndex === 0;
      if (typeof value === 'number' && Number.isFinite(value)) {
        return {
          value,
          type: Number,
          ...(isHeader ? { fontWeight: 'bold' as const } : {}),
        };
      }
      if (typeof value === 'boolean') {
        return {
          value,
          type: Boolean,
          ...(isHeader ? { fontWeight: 'bold' as const } : {}),
        };
      }
      return {
        value: neutralizeSpreadsheetFormula(value),
        type: String,
        ...(isHeader ? { fontWeight: 'bold' as const } : {}),
      };
    })
  );

  const columns = options.columnWidths?.map((width) => ({ width }));
  const buffer = await writeExcelArrayBuffer(sheetData, {
    sheet: options.sheetName,
    ...(columns ? { columns } : {}),
    ...(options.stickyRowsCount ? { stickyRowsCount: options.stickyRowsCount } : {}),
  });

  return new Blob([buffer], { type: XLSX_MIME });
}

/**
 * 触发浏览器下载 Blob 文件（统一委托至 @/utils/download，支持异步安全释放 Object URL）
 */
export function triggerBlobDownload(blob: Blob, fileName: string): void {
  triggerSafeBlobDownload(blob, null, fileName);
}
