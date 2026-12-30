import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import ActionPreviewCard from '../ActionPreviewCard.vue';
import AIChatActionPanel from '../AIChatActionPanel.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => fallback ?? key,
  }),
}));

describe('M2 ActionPreviewCard 新受控动作渲染与交互', () => {
  it('订单状态流转预览展示订单号、当前→目标状态与库存预留影响，支持确认与取消', async () => {
    const wrapper = mount(ActionPreviewCard, {
      props: {
        action: {
          entityType: 'order_transition',
          title: '订单状态流转预览',
          summary: {
            orderNo: 'ORD-2026-1001',
            currentStatus: 'pending',
            targetStatus: 'confirmed',
            inventoryImpact: '建立库存预留：流转后占用可用库存',
          },
        },
      },
    });

    const text = wrapper.text();
    expect(text).toContain('ORD-2026-1001');
    expect(text).toContain('pending');
    expect(text).toContain('confirmed');
    expect(text).toContain('建立库存预留');
    expect(text).toContain('订单状态流转');
    expect(text).toContain('确认执行');
    expect(text).toContain('取消');

    const buttons = wrapper.findAll('button');
    await buttons[0].trigger('click');
    await buttons[1].trigger('click');
    expect(wrapper.emitted('confirm')).toHaveLength(1);
    expect(wrapper.emitted('cancel')).toHaveLength(1);
  });

  it('门店调拨与客户沟通记录预览渲染关键字段，AIChatActionPanel 透传 cancel 事件', async () => {
    const transferWrapper = mount(ActionPreviewCard, {
      props: {
        action: {
          entityType: 'store_transfer',
          summary: {
            fromStoreName: '北京朝阳店',
            toStoreName: '上海徐汇店',
            variantSku: 'SKU-RED-42',
            quantity: 12,
            note: '紧急补货',
          },
        },
      },
    });
    expect(transferWrapper.text()).toContain('北京朝阳店');
    expect(transferWrapper.text()).toContain('上海徐汇店');
    expect(transferWrapper.text()).toContain('SKU-RED-42');
    expect(transferWrapper.text()).toContain('12');

    const commWrapper = mount(AIChatActionPanel, {
      props: {
        action: {
          type: 'action_preview',
          entityType: 'customer_communication',
          summary: {
            customerName: '王芳',
            type: 'wechat',
            content: '已微信同步报价单',
          },
        },
      },
    });
    expect(commWrapper.text()).toContain('王芳');
    expect(commWrapper.text()).toContain('已微信同步报价单');

    const buttons = commWrapper.findAll('button');
    await buttons[1].trigger('click');
    expect(commWrapper.emitted('cancel')).toHaveLength(1);
  });

  it('门店调拨流转预览展示单号、路线、状态流转、库存影响与取消原因', () => {
    const wrapper = mount(ActionPreviewCard, {
      props: {
        action: {
          entityType: 'store_transfer_transition',
          title: '门店调拨流转确认预览',
          summary: {
            transferNo: 'TRF-20261230-0001',
            routeLabel: '北京朝阳店 → 上海徐汇店',
            variantLabel: '羊绒大衣 · SKU-C-01',
            quantity: 5,
            actionLabel: '确认发货（调出）',
            statusFlow: '已审批 → 运输中',
            inventoryImpact: '确认发货后扣减调出仓现货 5 件（现货不足将无法提交）',
          },
        },
      },
    });
    expect(wrapper.text()).toContain('门店调拨流转');
    expect(wrapper.text()).toContain('确认执行');
    expect(wrapper.text()).toContain('TRF-20261230-0001');
    expect(wrapper.text()).toContain('北京朝阳店 → 上海徐汇店');
    expect(wrapper.text()).toContain('已审批 → 运输中');
    expect(wrapper.text()).toContain('扣减调出仓现货 5 件');
  });

  it('创建销售员预览中的敏感密码始终以脱敏文本呈现', () => {
    const wrapper = mount(ActionPreviewCard, {
      props: {
        action: {
          entityType: 'salesperson',
          summary: { name: '小李', password: '[REDACTED]', store: '旗舰店' },
        },
      },
    });
    expect(wrapper.text()).toContain('[REDACTED]');
  });
});
