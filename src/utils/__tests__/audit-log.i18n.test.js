import { beforeEach, describe, expect, it } from 'vitest';

import { formatAuditAction, formatAuditTarget } from '../audit-log';
import { useI18n } from '@/composables/useI18n';

describe('audit-log i18n', () => {
  beforeEach(async () => {
    await useI18n().setLocale('zh-CN');
  });

  it('returns locale-backed labels for known actions in both languages', async () => {
    expect(formatAuditAction('order.create')).toBe('创建订单');

    await useI18n().setLocale('en-US');
    expect(formatAuditAction('order.create')).toBe('Create order');

    await useI18n().setLocale('zh-CN');
  });

  it('falls back to locale-backed heuristic assembly for unknown actions', () => {
    // 未收录动作：目标 + 动词拼装，目标/动词同样查 locale
    expect(formatAuditAction('gadget.frobnicate')).toBe('Gadget frobnicate');
  });

  it('formats targets and the generic target placeholder via locale', async () => {
    expect(formatAuditTarget({ target_type: 'order', target_label: 'ORD-1' })).toBe('订单 / ORD-1');
    expect(formatAuditTarget({})).toBe('目标对象');

    await useI18n().setLocale('en-US');
    expect(formatAuditTarget({})).toBe('Target');
    await useI18n().setLocale('zh-CN');
  });
});
