import { describe, expect, it, vi } from 'vitest';

import { parseContentDispositionFilename, triggerBlobDownload } from '../download';

describe('parseContentDispositionFilename', () => {
  it('does not swallow the trailing quote of quoted filenames', () => {
    // 回归：历史实现 /filename="?(.+)"/ 的贪婪 (.+) 会把尾部引号
    // 一起捕获，实际下载的文件名是 `orders.csv"`
    expect(parseContentDispositionFilename('attachment; filename="orders-2026.csv"')).toBe(
      'orders-2026.csv'
    );
  });

  it('parses unquoted filenames', () => {
    expect(parseContentDispositionFilename('attachment; filename=orders.csv')).toBe('orders.csv');
  });

  it('decodes RFC 5987 filename* and prefers it', () => {
    const encoded = encodeURIComponent('订单导出.csv');
    expect(
      parseContentDispositionFilename(
        `attachment; filename="fallback.csv"; filename*=UTF-8''${encoded}`
      )
    ).toBe('订单导出.csv');
  });

  it('prefers filename* over plain filename and stops at parameter boundaries', () => {
    // RFC 5987：filename* 优先于 filename
    expect(
      parseContentDispositionFilename(`attachment; filename="a.csv"; filename*=UTF-8''b.csv`)
    ).toBe('b.csv');
  });

  it('returns null for missing or malformed headers', () => {
    expect(parseContentDispositionFilename(null)).toBeNull();
    expect(parseContentDispositionFilename('')).toBeNull();
    expect(parseContentDispositionFilename('attachment')).toBeNull();
  });
});

describe('triggerBlobDownload', () => {
  it('falls back to the provided name when disposition is absent', () => {
    // jsdom 无原生 URL.createObjectURL/download 语义，这里只验证不抛错
    const created = [];
    const originalCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag) => {
      const el = originalCreate(tag);
      if (tag === 'a') created.push(el);
      return el;
    });
    URL.createObjectURL = vi.fn(() => 'blob:mock');
    URL.revokeObjectURL = vi.fn();

    const used = triggerBlobDownload(new Blob(['x']), null, 'fallback.csv');
    expect(used).toBe('fallback.csv');
    expect(created[0].download).toBe('fallback.csv');
    vi.restoreAllMocks();
  });
});
