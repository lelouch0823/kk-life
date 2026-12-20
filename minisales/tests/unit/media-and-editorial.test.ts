import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS } from '../../miniprogram/config/api';
import {
  clearMediaToken,
  ensureMediaToken,
  resolveMediaUrl,
  stripMediaAccessToken,
} from '../../miniprogram/services/media/index';
import {
  formatEditorialPrice,
  resolveOrderStatus,
  resolveProcurementStatus,
  resolveStockBadge,
  resolveSwatchMeta,
  resolveVisualMatchBadge,
} from '../../miniprogram/utils/editorial';
import { maskIpAddress, maskPhone } from '../../miniprogram/utils/privacy';
import { resetWxMockStorage } from '../setup/wx';

describe('Media token signing & Editorial design contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWxMockStorage();
    clearMediaToken();
  });

  it('fetches and caches short-lived sales media token and appends ?access= to /file/* URLs', async () => {
    wx.setStorageSync(STORAGE_KEYS.ACCESS_TOKEN, 'jwt-valid');
    vi.mocked(wx.request).mockImplementation((opts) => {
      opts.success?.({
        statusCode: 200,
        data: {
          success: true,
          data: { token: 'signed-media-abc', expiresIn: 600, expiresAt: Date.now() + 600000 },
        },
        header: {},
        cookies: [],
        profile: {} as WechatMiniprogram.RequestProfile,
        errMsg: 'request:ok',
      });
      return {} as WechatMiniprogram.RequestTask;
    });

    const t1 = await ensureMediaToken();
    const t2 = await ensureMediaToken();
    expect(t1).toBe('signed-media-abc');
    expect(t2).toBe('signed-media-abc');
    expect(wx.request).toHaveBeenCalledTimes(1);

    expect(resolveMediaUrl('/file/abc123')).toBe(
      'http://127.0.0.1:8080/file/abc123?access=signed-media-abc'
    );
    // 历史快照残留旧过期 access= 时自动替换为当前最新票据，同时保留其余参数
    expect(
      resolveMediaUrl('http://127.0.0.1:8080/file/abc123?w=640&access=stale-expired-tk')
    ).toBe('http://127.0.0.1:8080/file/abc123?w=640&access=signed-media-abc');
    expect(stripMediaAccessToken('https://index.kaylaart.com/file/k1?access=old&fit=contain')).toBe(
      'https://index.kaylaart.com/file/k1?fit=contain'
    );
    expect(resolveMediaUrl('raw-key-9')).toBe(
      'http://127.0.0.1:8080/file/raw-key-9?access=signed-media-abc'
    );
    expect(resolveMediaUrl('wxfile://tmp_123.jpg')).toBe('wxfile://tmp_123.jpg');
  });

  it('resolves semantic tones, backend procurement statuses, privacy masks, and formatted prices', () => {
    expect(resolveSwatchMeta('象牙白')).toEqual({ key: 'ivory', lightBorder: true });
    expect(resolveSwatchMeta('焦糖棕')).toEqual({ key: 'caramel', lightBorder: false });
    expect(resolveSwatchMeta('未知色')).toEqual({ key: 'taupe', lightBorder: false });

    expect(resolveOrderStatus('pending')).toEqual({ key: 'pending', label: '待审核', tone: 'warning' });
    expect(resolveOrderStatus('fulfilled')).toEqual({ key: 'fulfilled', label: '已完成', tone: 'success' });

    // 对齐后端 ORDER_PROCUREMENT_STATUSES 与 projectOrderLineStatus
    expect(resolveProcurementStatus('none')).toBeNull();
    expect(resolveProcurementStatus('unprocured')).toBeNull();
    expect(resolveProcurementStatus('partially_procured')).toEqual({
      key: 'partially_procured',
      label: '部分采购',
      tone: 'warning',
    });
    expect(resolveProcurementStatus('fully_procured')?.label).toBe('已齐采');
    expect(resolveProcurementStatus('ready')?.label).toBe('待发货');
    expect(resolveProcurementStatus('partially_shipped')?.label).toBe('部分出货');

    expect(maskPhone('13812345678')).toBe('138****5678');
    expect(maskPhone('+86 13900009999')).toBe('139****9999');
    expect(maskIpAddress('203.0.113.42')).toBe('203.0.*.*');
    expect(maskIpAddress('2001:db8:85a3::8a2e')).toBe('2001:db8:****');
    expect(resolveStockBadge(0).tone).toBe('warning');
    expect(resolveStockBadge(2).label).toContain('低库存');
    expect(resolveStockBadge(10).tone).toBe('success');
    expect(resolveVisualMatchBadge('high', 0.92).label).toBe('高度相似');

    expect(formatEditorialPrice(1280, 'CNY')).toEqual({
      symbol: '¥',
      intPart: '1,280',
      decPart: '',
      fullText: '¥1,280',
      currency: 'CNY',
    });
    expect(formatEditorialPrice(1280.5, 'USD')?.fullText).toBe('$1,280.50');
  });
});
