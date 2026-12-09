import { describe, expect, it } from 'vitest';
import {
  parseCsvRows,
  parseSpreadsheetFile,
  writeExcelArrayBuffer,
  writeSimpleExcelBlob,
} from '../spreadsheet';

describe('spreadsheet utility', () => {
  it('parses RFC 4180 CSV with BOM, quoted commas, newlines, and escaped quotes', () => {
    const csv = '\uFEFFName,Price,Note\r\n"Acme, ""Pro""",99.5,"Line 1\nLine 2"\r\n\r\n';
    expect(parseCsvRows(csv)).toEqual([
      ['Name', 'Price', 'Note'],
      ['Acme, "Pro"', '99.5', 'Line 1\nLine 2'],
    ]);
  });

  it('roundtrips xlsx generation and parsing via write-excel-file and read-excel-file', async () => {
    const blob = await writeSimpleExcelBlob(
      [
        ['name', 'sku', 'price', 'stock_quantity'],
        ['Example Product', 'SKU-001', 99, 100],
      ],
      {
        sheetName: 'Products',
        columnWidths: [20, 14, 10, 14],
        stickyRowsCount: 1,
      }
    );

    const buffer =
      typeof blob.arrayBuffer === 'function'
        ? await blob.arrayBuffer()
        : await new Promise<ArrayBuffer>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as ArrayBuffer);
            reader.onerror = () => reject(reader.error);
            reader.readAsArrayBuffer(blob);
          });
    const rows = await parseSpreadsheetFile({
      name: 'product_template.xlsx',
      arrayBuffer: async () => buffer,
    });

    expect(rows).toEqual([
      ['name', 'sku', 'price', 'stock_quantity'],
      ['Example Product', 'SKU-001', 99, 100],
    ]);
  });

  it('parses csv files through parseSpreadsheetFile', async () => {
    const encoded = new TextEncoder().encode('名称,电话\n张三,13800138000\n');
    const rows = await parseSpreadsheetFile({
      name: 'customers.csv',
      arrayBuffer: async () => encoded.buffer,
    });

    expect(rows).toEqual([
      ['名称', '电话'],
      ['张三', '13800138000'],
    ]);
  });

  it('rejects unsupported legacy .xls files with a clear error', async () => {
    await expect(
      parseSpreadsheetFile({
        name: 'legacy.xls',
        arrayBuffer: async () => new ArrayBuffer(8),
      })
    ).rejects.toThrow('.xls');
  });

  it('supports styled merged rows via writeExcelArrayBuffer', async () => {
    const buffer = await writeExcelArrayBuffer(
      [
        [
          {
            value: 'Summary',
            type: String,
            fontWeight: 'bold',
            columnSpan: 2,
            backgroundColor: '#0F172A',
            textColor: '#FFFFFF',
          },
          null,
        ],
        [
          { value: 'SKU', type: String, fontWeight: 'bold' },
          { value: 'Price', type: String, fontWeight: 'bold' },
        ],
        [
          { value: 'SKU-1', type: String },
          { value: 12.5, type: Number, format: '0.00' },
        ],
      ],
      { sheet: 'Report', columns: [{ width: 16 }, { width: 12 }], stickyRowsCount: 2 }
    );

    const rows = await parseSpreadsheetFile({
      name: 'report.xlsx',
      arrayBuffer: async () => buffer,
    });

    expect(rows).toEqual([
      ['Summary', ''],
      ['SKU', 'Price'],
      ['SKU-1', 12.5],
    ]);
  });
});
