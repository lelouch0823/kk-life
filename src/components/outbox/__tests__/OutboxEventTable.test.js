import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';

const EVENT_DISPLAY_LABELS = {
  'eventDisplay.domainEvents.purchase_receipt_recorded': '采购收货已登记',
  'eventDisplay.domainEvents.file_uploaded': '文件已上传',
  'eventDisplay.domainEvents.purchase_order_created': '采购单已创建',
  'eventDisplay.consumers.webhook': 'Webhook',
  'eventDisplay.consumers.notification': '通知',
  'eventDisplay.consumerStatuses.published': '已完成',
  'eventDisplay.consumerStatuses.failed': '失败',
  'eventDisplay.backupRestoreStatuses.completed': '已完成',
  'eventDisplay.misc.eventSuffix': '事件',
};

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => EVENT_DISPLAY_LABELS[key] ?? fallback ?? key,
  }),
}));

describe('OutboxEventTable', () => {
  it('renders friendly event and consumer labels instead of raw backend codes', async () => {
    const module = await import('../OutboxEventTable.vue');
    const OutboxEventTable = module.default;

    const wrapper = mount(OutboxEventTable, {
      props: {
        selectedEventId: 'evt-1',
        events: [
          {
            id: 'evt-1',
            event_type: 'purchase_receipt_recorded',
            aggregate_id: 'po-1',
            created_at: '2026-04-13T08:00:00.000Z',
            consumerJobs: [{ consumer_name: 'webhook', status: 'published' }],
          },
        ],
      },
    });

    const text = wrapper.text();

    expect(text).toContain('采购收货已登记');
    expect(text).toContain('Webhook · 已完成');
    expect(text).not.toContain('purchase_receipt_recorded');
    expect(text).not.toContain('webhook · published');
  });
});
