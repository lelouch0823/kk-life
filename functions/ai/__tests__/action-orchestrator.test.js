import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AIActionOrchestrator } from '../action-orchestrator.js';
import { getActionAdapter } from '../action-registry.js';
import { extractActionSlots } from '../slot-extraction.js';
import { resolvePurchaseOrderItemsSlot } from '../slot-resolvers.js';

function createSessionStoreMock() {
  return {
    getLatestActiveSession: vi.fn(async () => null),
    createSession: vi.fn(async (payload) => ({
      id: 'act-1',
      status: 'collecting',
      slots_json: '{}',
      ...payload,
    })),
    updateSession: vi.fn(async (_id, patch) => patch),
  };
}

describe('AIActionOrchestrator', () => {
  let sessionStore;
  let submitters;
  let orchestrator;

  beforeEach(() => {
    sessionStore = createSessionStoreMock();
    submitters = {
      create_order: vi.fn(async () => ({ id: 'ord-1', label: 'ORD-1' })),
      create_customer: vi.fn(async () => ({ id: 'cus-1', label: 'Alice' })),
    };
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {},
      extractActionSlots: () => ({}),
    });
  });

  it('returns slot_request when required fields are missing', async () => {
    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '帮我创建订单',
      slots: { productName: 'Classic Runner' },
    });

    expect(result.kind).toBe('slot_request');
    expect(result.payload.missingSlots).toContain('salespersonId');
    expect(submitters.create_order).not.toHaveBeenCalled();
  });

  it('returns action_preview when required fields are complete', async () => {
    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '帮我新增客户',
      slots: { name: 'Alice' },
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary).toEqual(expect.objectContaining({ name: 'Alice' }));
    expect(submitters.create_customer).not.toHaveBeenCalled();
  });

  it('extracts initial slots from natural language before deciding missing fields', async () => {
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {},
      extractActionSlots: () => ({ name: 'Alice', phone: '13800000000' }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '新增客户 Alice，电话 13800000000',
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary).toEqual(
      expect.objectContaining({ name: 'Alice', phone: '13800000000' })
    );
  });

  it('merges context-provided slots before evaluating missing fields', async () => {
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {},
      extractActionSlots: () => ({ quantity: 2 }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '创建订单 2 件',
      slots: {
        productName: 'Classic Runner',
        productId: 'prod-1',
        variantId: 'var-1',
        salespersonId: 'sp-1',
      },
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary).toEqual(
      expect.objectContaining({
        productId: 'prod-1',
        variantId: 'var-1',
        salespersonId: 'sp-1',
        quantity: 2,
      })
    );
  });

  it('submits only after explicit confirmation in awaiting_confirmation state', async () => {
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-1',
      user_id: 'user-1',
      action_type: 'create_customer',
      entity_type: 'customer',
      status: 'awaiting_confirmation',
      slots_json: JSON.stringify({ name: 'Alice' }),
      preview_json: JSON.stringify({ title: '客户创建预览' }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '确认',
      confirmation: true,
    });

    expect(result.kind).toBe('action_submitted');
    expect(submitters.create_customer).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Alice' })
    );
    expect(result.payload.targetModule).toBe('customers');
  });

  it('includes purchase-order side effect metadata in the submitted payload', async () => {
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-po-1',
      user_id: 'user-1',
      action_type: 'create_purchase_order',
      entity_type: 'purchase_order',
      status: 'awaiting_confirmation',
      slots_json: JSON.stringify({
        mode: 'manual',
        items: [{ product_id: 'prod-1', variant_id: 'var-1', quantity: 2, unit_cost: 12 }],
      }),
      preview_json: JSON.stringify({ title: '采购单创建预览' }),
    });
    submitters.create_purchase_order = vi.fn(async () => ({
      id: 'po-1',
      label: 'PO-1',
      purchaseOrderCreated: {
        created: { id: 'po-1', po_no: 'PO-1' },
        mode: 'manual',
        orderIds: [],
        items: [{ product_id: 'prod-1', variant_id: 'var-1', quantity: 2, unit_cost: 12 }],
      },
    }));

    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {},
      extractActionSlots: () => ({}),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '确认',
      confirmation: true,
    });

    expect(result.kind).toBe('action_submitted');
    expect(sessionStore.updateSession).toHaveBeenCalledWith(
      'act-po-1',
      expect.objectContaining({
        status: 'submitted_pending_effects',
      })
    );
    expect(result.payload.purchaseOrderCreated).toEqual({
      created: { id: 'po-1', po_no: 'PO-1' },
      mode: 'manual',
      orderIds: [],
      items: [{ product_id: 'prod-1', variant_id: 'var-1', quantity: 2, unit_cost: 12 }],
    });
  });

  it('keeps product submissions pending until post-submit side effects complete', async () => {
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-prod-1',
      user_id: 'user-1',
      action_type: 'create_product',
      entity_type: 'product',
      status: 'awaiting_confirmation',
      slots_json: JSON.stringify({
        name: 'Sneaker',
        variants: [
          {
            sku: 'SKU-1',
            price: 100,
            cost_price: 50,
            stock_quantity: 5,
            alert_threshold: 2,
            status: 'active',
          },
        ],
      }),
      preview_json: JSON.stringify({ title: '商品创建预览' }),
    });
    submitters.create_product = vi.fn(async () => ({
      id: 'prod-1',
      label: 'Sneaker',
      productCreated: {
        created: { id: 'prod-1', name: 'Sneaker' },
      },
    }));

    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {},
      extractActionSlots: () => ({}),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '确认',
      confirmation: true,
    });

    expect(result.kind).toBe('action_submitted');
    expect(sessionStore.updateSession).toHaveBeenCalledWith(
      'act-prod-1',
      expect.objectContaining({
        status: 'submitted_pending_effects',
      })
    );
    expect(result.payload.productCreated).toEqual({
      created: { id: 'prod-1', name: 'Sneaker' },
    });
  });

  it('keeps order submissions pending until post-submit side effects complete', async () => {
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-order-1',
      user_id: 'user-1',
      action_type: 'create_order',
      entity_type: 'order',
      status: 'awaiting_confirmation',
      slots_json: JSON.stringify({
        productName: 'Classic Runner',
        salespersonId: 'sp-1',
        quantity: 2,
      }),
      preview_json: JSON.stringify({ title: '订单创建预览' }),
    });
    submitters.create_order = vi.fn(async () => ({
      id: 'ord-1',
      label: 'ORD-1',
      orderCreated: {
        created: { id: 'ord-1', orderNo: 'ORD-1' },
        salespersonId: 'sp-1',
      },
    }));

    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {},
      extractActionSlots: () => ({}),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '确认',
      confirmation: true,
    });

    expect(result.kind).toBe('action_submitted');
    expect(sessionStore.updateSession).toHaveBeenCalledWith(
      'act-order-1',
      expect.objectContaining({
        status: 'submitted_pending_effects',
      })
    );
    expect(result.payload.orderCreated).toEqual({
      created: { id: 'ord-1', orderNo: 'ORD-1' },
      salespersonId: 'sp-1',
    });
  });

  it('replays a pending purchase-order submission without re-running the submitter', async () => {
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-po-2',
      user_id: 'user-1',
      action_type: 'create_purchase_order',
      entity_type: 'purchase_order',
      status: 'submitted_pending_effects',
      slots_json: JSON.stringify({
        mode: 'manual',
        items: [{ product_id: 'prod-1', variant_id: 'var-1', quantity: 2, unit_cost: 12 }],
      }),
      preview_json: JSON.stringify({
        title: '采购单创建预览',
        submittedPayload: {
          sessionId: 'act-po-2',
          entityType: 'purchase_order',
          createdEntityId: 'po-2',
          createdEntityLabel: 'PO-2',
          purchaseOrderCreated: {
            created: { id: 'po-2', po_no: 'PO-2' },
            mode: 'manual',
            orderIds: [],
            items: [{ product_id: 'prod-1', variant_id: 'var-1', quantity: 2, unit_cost: 12 }],
          },
          targetModule: 'purchase_orders',
          successMessage: '已完成创建，请前往对应模块查看。',
        },
      }),
    });
    submitters.create_purchase_order = vi.fn(async () => ({
      id: 'po-should-not-run',
      label: 'PO-SHOULD-NOT-RUN',
    }));

    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {},
      extractActionSlots: () => ({}),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '继续',
      confirmation: false,
    });

    expect(result).toEqual({
      kind: 'action_submitted',
      payload: {
        sessionId: 'act-po-2',
        entityType: 'purchase_order',
        createdEntityId: 'po-2',
        createdEntityLabel: 'PO-2',
        purchaseOrderCreated: {
          created: { id: 'po-2', po_no: 'PO-2' },
          mode: 'manual',
          orderIds: [],
          items: [{ product_id: 'prod-1', variant_id: 'var-1', quantity: 2, unit_cost: 12 }],
        },
        targetModule: 'purchase_orders',
        successMessage: '已完成创建，请前往对应模块查看。',
      },
    });
    expect(submitters.create_purchase_order).not.toHaveBeenCalled();
  });

  it('collects the next missing slot from a follow-up user reply', async () => {
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-2',
      user_id: 'user-1',
      action_type: 'create_customer',
      entity_type: 'customer',
      status: 'collecting',
      slots_json: JSON.stringify({}),
      preview_json: null,
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: 'Alice',
      confirmation: false,
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary).toEqual(expect.objectContaining({ name: 'Alice' }));
  });

  it('resolves collected slot values before preview when a slot resolver is configured', async () => {
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-3',
      user_id: 'user-1',
      action_type: 'create_order',
      entity_type: 'order',
      status: 'collecting',
      slots_json: JSON.stringify({ productName: 'Classic Runner' }),
      preview_json: null,
    });

    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        order: {
          salespersonId: vi.fn(async (rawValue) => (rawValue === '张三' ? 'sp-1' : rawValue)),
        },
      },
      extractActionSlots: () => ({ salespersonId: '张三' }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '张三',
      confirmation: false,
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary).toEqual(
      expect.objectContaining({
        productName: 'Classic Runner',
        salespersonId: 'sp-1',
      })
    );
  });

  it('resolves order variant from extracted color and size hints', async () => {
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        order: {
          variantId: vi.fn(async (_rawValue, slots) => {
            if (slots.productId === 'prod-1' && slots.color === '黑色' && slots.size === '42')
              return 'var-42-black';
            return _rawValue;
          }),
          productId: vi.fn(async (rawValue) => rawValue),
        },
      },
      extractActionSlots: () => ({
        productName: '跑鞋',
        productId: 'prod-1',
        salespersonId: 'sp-1',
        color: '黑色',
        size: '42',
        quantity: 2,
        variantId: '',
      }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '帮我创建订单，跑鞋 黑色 42码 给张三 2件',
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary).toEqual(
      expect.objectContaining({
        productId: 'prod-1',
        variantId: 'var-42-black',
      })
    );
  });

  it('resolves manual purchase-order items from variant query', async () => {
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        purchase_order: {
          items: vi.fn(async (items) =>
            items.map((item) => ({
              ...item,
              product_id: 'prod-1',
              variant_id: 'var-1',
            }))
          ),
        },
      },
      extractActionSlots: () => ({
        mode: 'manual',
        items: [{ variant_query: '跑鞋 黑色 42', quantity: 20, unit_cost: 60 }],
      }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '创建采购单，跑鞋 黑色 42 补货 20件 单价60',
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary.items).toEqual([
      expect.objectContaining({
        product_id: 'prod-1',
        variant_id: 'var-1',
        quantity: 20,
      }),
    ]);
  });

  it('requests purchase-order items before previewing manual mode', async () => {
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {},
      extractActionSlots: () => ({
        mode: 'manual',
      }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '创建采购单',
    });

    expect(result.kind).toBe('slot_request');
    expect(result.payload.missingSlots).toContain('items');
  });

  it('keeps collecting purchase-order items until manual items are resolved to concrete variants', async () => {
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        purchase_order: {
          items: vi.fn(async (items) => items),
        },
      },
      extractActionSlots: () => ({
        mode: 'manual',
        items: [{ variant_query: '跑鞋 黑色 42', quantity: 20 }],
      }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '创建采购单，跑鞋 黑色 42 补货 20件',
    });

    expect(result.kind).toBe('slot_request');
    expect(result.payload.missingSlots).toContain('items');
  });

  it('accepts plain manual item follow-up text without repeating 采购单 during item collection', async () => {
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-1',
      user_id: 'user-1',
      action_type: 'create_purchase_order',
      entity_type: 'purchase_order',
      status: 'collecting',
      slots_json: JSON.stringify({ mode: 'manual' }),
      preview_json: '{}',
    });

    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        purchase_order: {
          items: vi.fn(async (items) =>
            items.map((item) => ({
              ...item,
              product_id: 'prod-1',
              variant_id: 'var-1',
            }))
          ),
        },
      },
      extractActionSlots,
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '跑鞋 黑色 42 补货 20件 单价60',
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary.items).toEqual([
      expect.objectContaining({
        product_id: 'prod-1',
        variant_id: 'var-1',
        quantity: 20,
      }),
    ]);
  });

  it('preserves already-resolved manual items when a follow-up adds another purchase-order item', async () => {
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-1',
      user_id: 'user-1',
      action_type: 'create_purchase_order',
      entity_type: 'purchase_order',
      status: 'collecting',
      slots_json: JSON.stringify({
        mode: 'manual',
        items: [
          {
            variant_query: '跑鞋 黑色 42',
            product_id: 'prod-1',
            variant_id: 'var-1',
            quantity: 20,
            unit_cost: 60,
          },
        ],
      }),
      preview_json: '{}',
    });

    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        purchase_order: {
          items: vi.fn(async (items) =>
            items.map((item, index) =>
              index === 0 && item.product_id
                ? item
                : {
                    ...item,
                    product_id: 'prod-2',
                    variant_id: 'var-2',
                  }
            )
          ),
        },
      },
      extractActionSlots,
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '凉鞋 白色 38 补货 10件 单价50',
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary.items).toEqual([
      expect.objectContaining({
        product_id: 'prod-1',
        variant_id: 'var-1',
        quantity: 20,
      }),
      expect.objectContaining({
        product_id: 'prod-2',
        variant_id: 'var-2',
        quantity: 10,
      }),
    ]);
  });

  it('returns item candidates and accepts numeric choice for a single ambiguous purchase-order item', async () => {
    const variantRepo = {
      searchForAI: vi.fn().mockResolvedValueOnce({
        items: [
          {
            id: 'var-1',
            product_id: 'prod-1',
            sku: 'SKU-BLK-42-A',
            cost_price: 60,
            variantLabel: '黑色 / 42',
            product: { name: '跑鞋', brand: 'KK' },
          },
          {
            id: 'var-2',
            product_id: 'prod-1',
            sku: 'SKU-BLK-42-B',
            cost_price: 61,
            variantLabel: '黑色 / 42',
            product: { name: '跑鞋', brand: 'KK' },
          },
        ],
        total: 2,
      }),
    };

    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        purchase_order: {
          items: (items) => resolvePurchaseOrderItemsSlot(items, { variantRepo }),
        },
      },
      extractActionSlots,
    });

    const initial = await orchestrator.advance({
      userId: 'user-1',
      text: '创建采购单，跑鞋 黑色 42 补货 20件 单价60',
    });

    expect(initial.kind).toBe('slot_request');
    expect(initial.payload.fields[0].candidates).toHaveLength(2);

    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-1',
      user_id: 'user-1',
      action_type: 'create_purchase_order',
      entity_type: 'purchase_order',
      status: 'collecting',
      slots_json: JSON.stringify({
        mode: 'manual',
        items: '',
        __candidateChoices: {
          items: initial.payload.fields[0].candidates,
        },
      }),
      preview_json: '{}',
    });

    const followUp = await orchestrator.advance({
      userId: 'user-1',
      text: '2',
    });

    expect(followUp.kind).toBe('action_preview');
    expect(followUp.payload.summary.items).toEqual([
      expect.objectContaining({
        product_id: 'prod-1',
        variant_id: 'var-2',
        quantity: 20,
      }),
    ]);
  });

  it('keeps resolved items while offering candidates for the ambiguous line in a multi-item draft', async () => {
    const variantRepo = {
      searchForAI: vi
        .fn()
        .mockResolvedValueOnce({
          items: [{ id: 'var-1', product_id: 'prod-1', cost_price: 60 }],
          total: 1,
        })
        .mockResolvedValueOnce({
          items: [
            {
              id: 'var-2',
              product_id: 'prod-2',
              sku: 'SKU-WHT-38-A',
              cost_price: 50,
              variantLabel: '白色 / 38',
              product: { name: '凉鞋', brand: 'KK' },
            },
            {
              id: 'var-3',
              product_id: 'prod-2',
              sku: 'SKU-WHT-38-B',
              cost_price: 52,
              variantLabel: '白色 / 38',
              product: { name: '凉鞋', brand: 'KK' },
            },
          ],
          total: 2,
        }),
    };

    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        purchase_order: {
          items: (items) => resolvePurchaseOrderItemsSlot(items, { variantRepo }),
        },
      },
      extractActionSlots,
    });

    const initial = await orchestrator.advance({
      userId: 'user-1',
      text: '创建采购单，跑鞋 黑色 42 补货 20件 单价60；凉鞋 白色 38 补货 10件 单价50',
    });

    expect(initial.kind).toBe('slot_request');
    expect(initial.payload.fields[0].candidates).toHaveLength(2);
    expect(initial.payload.fields[0].candidates[0].value).toEqual([
      expect.objectContaining({
        product_id: 'prod-1',
        variant_id: 'var-1',
        quantity: 20,
      }),
      expect.objectContaining({
        product_id: 'prod-2',
        variant_id: 'var-2',
        quantity: 10,
      }),
    ]);
  });

  it('keeps candidate-driven item choices while continuing to resolve later ambiguous items', async () => {
    const variantRepo = {
      searchForAI: vi
        .fn()
        .mockResolvedValueOnce({
          items: [
            {
              id: 'var-1',
              product_id: 'prod-1',
              sku: 'SKU-BLK-42-A',
              cost_price: 60,
              variantLabel: '黑色 / 42',
              product: { name: '跑鞋', brand: 'KK' },
            },
            {
              id: 'var-2',
              product_id: 'prod-1',
              sku: 'SKU-BLK-42-B',
              cost_price: 61,
              variantLabel: '黑色 / 42',
              product: { name: '跑鞋', brand: 'KK' },
            },
          ],
          total: 2,
        })
        .mockResolvedValueOnce({
          items: [
            {
              id: 'var-3',
              product_id: 'prod-2',
              sku: 'SKU-WHT-38-A',
              cost_price: 50,
              variantLabel: '白色 / 38',
              product: { name: '凉鞋', brand: 'KK' },
            },
            {
              id: 'var-4',
              product_id: 'prod-2',
              sku: 'SKU-WHT-38-B',
              cost_price: 52,
              variantLabel: '白色 / 38',
              product: { name: '凉鞋', brand: 'KK' },
            },
          ],
          total: 2,
        }),
    };

    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        purchase_order: {
          items: (items) => resolvePurchaseOrderItemsSlot(items, { variantRepo }),
        },
      },
      extractActionSlots,
    });

    const initial = await orchestrator.advance({
      userId: 'user-1',
      text: '创建采购单，跑鞋 黑色 42 补货 20件 单价60；凉鞋 白色 38 补货 10件 单价50',
    });

    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-1',
      user_id: 'user-1',
      action_type: 'create_purchase_order',
      entity_type: 'purchase_order',
      status: 'collecting',
      slots_json: JSON.stringify({
        mode: 'manual',
        items: '',
        __candidateChoices: {
          items: initial.payload.fields[0].candidates,
        },
      }),
      preview_json: '{}',
    });

    const secondRound = await orchestrator.advance({
      userId: 'user-1',
      text: '2',
    });

    expect(secondRound.kind).toBe('slot_request');
    expect(secondRound.payload.fields[0].candidates).toHaveLength(2);
    expect(secondRound.payload.fields[0].candidates[0].value).toEqual([
      expect.objectContaining({
        product_id: 'prod-1',
        variant_id: 'var-2',
        quantity: 20,
      }),
      expect.objectContaining({
        product_id: 'prod-2',
        variant_id: 'var-3',
        quantity: 10,
      }),
    ]);
  });

  it('requests order ids before previewing from-orders mode', async () => {
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {},
      extractActionSlots: () => ({
        mode: 'from_orders',
      }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '根据订单创建采购单',
    });

    expect(result.kind).toBe('slot_request');
    expect(result.payload.missingSlots).toContain('order_ids');
  });

  it('resolves multiple manual purchase-order items as a batch', async () => {
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        purchase_order: {
          items: vi.fn(async (items) =>
            items.map((item, index) => ({
              ...item,
              product_id: `prod-${index + 1}`,
              variant_id: `var-${index + 1}`,
            }))
          ),
        },
      },
      extractActionSlots: () => ({
        mode: 'manual',
        items: [
          { variant_query: '跑鞋 黑色 42', quantity: 20, unit_cost: 60 },
          { variant_query: '凉鞋 白色 38', quantity: 10, unit_cost: 50 },
        ],
      }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '创建采购单，跑鞋 黑色 42 补货 20件 单价60；凉鞋 白色 38 补货 10件 单价50',
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary.items).toEqual([
      expect.objectContaining({ product_id: 'prod-1', variant_id: 'var-1', quantity: 20 }),
      expect.objectContaining({ product_id: 'prod-2', variant_id: 'var-2', quantity: 10 }),
    ]);
  });

  it('resolves productId and variantId for orders without page context when resolvers can uniquely match', async () => {
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        order: {
          productId: vi.fn(async (_rawValue, slots) =>
            slots.productName === '跑鞋' ? 'prod-1' : _rawValue
          ),
          variantId: vi.fn(async (_rawValue, slots) => {
            if (slots.productId === 'prod-1' && slots.color === '黑色' && slots.size === '42')
              return 'var-42-black';
            return _rawValue;
          }),
        },
      },
      extractActionSlots: () => ({
        productName: '跑鞋',
        salespersonId: 'sp-1',
        color: '黑色',
        size: '42',
        quantity: 2,
      }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '帮我创建订单，跑鞋 黑色 42码 给张三 2件',
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary).toEqual(
      expect.objectContaining({
        productId: 'prod-1',
        variantId: 'var-42-black',
      })
    );
  });

  it('runs slot resolvers in dependency-safe order so variantId can depend on resolved productId', async () => {
    const resolverCalls = [];
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        order: {
          productId: vi.fn(async (_rawValue, slots) => {
            resolverCalls.push(`product:${slots.productName}`);
            return 'prod-1';
          }),
          variantId: vi.fn(async (_rawValue, slots) => {
            resolverCalls.push(`variant:${slots.productId}`);
            return slots.productId === 'prod-1' ? 'var-1' : '';
          }),
        },
      },
      extractActionSlots: () => ({
        productName: '跑鞋',
        salespersonId: 'sp-1',
        quantity: 1,
      }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '创建订单 跑鞋',
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary).toEqual(
      expect.objectContaining({
        productId: 'prod-1',
        variantId: 'var-1',
      })
    );
    expect(resolverCalls).toEqual(['product:跑鞋', 'variant:prod-1']);
  });

  it('returns candidate choices in slot_request when a resolver is ambiguous', async () => {
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {
        order: {
          salespersonId: vi.fn(async () => ({
            kind: 'candidates',
            candidates: [
              { value: 'sp-1', label: '张三', description: '深圳店' },
              { value: 'sp-2', label: '张三', description: '广州店' },
            ],
          })),
        },
      },
      extractActionSlots: () => ({
        productName: '跑鞋',
        salespersonId: '张三',
      }),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '给张三创建订单，商品名 跑鞋',
    });

    expect(result.kind).toBe('slot_request');
    expect(result.payload.fields).toEqual([
      expect.objectContaining({
        key: 'salespersonId',
        candidates: [
          expect.objectContaining({ value: 'sp-1' }),
          expect.objectContaining({ value: 'sp-2' }),
        ],
      }),
    ]);
  });

  it('accepts a numeric candidate choice in the next collecting turn', async () => {
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-4',
      user_id: 'user-1',
      action_type: 'create_order',
      entity_type: 'order',
      status: 'collecting',
      slots_json: JSON.stringify({
        productName: '跑鞋',
        __candidateChoices: {
          salespersonId: [
            { value: 'sp-1', label: '张三', description: '深圳店' },
            { value: 'sp-2', label: '张三', description: '广州店' },
          ],
        },
      }),
      preview_json: null,
    });

    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      slotResolvers: {},
      extractActionSlots: () => ({}),
    });

    const result = await orchestrator.advance({
      userId: 'user-1',
      text: '1',
      confirmation: false,
    });

    expect(result.kind).toBe('action_preview');
    expect(result.payload.summary).toEqual(
      expect.objectContaining({
        salespersonId: 'sp-1',
      })
    );
  });

  it('seals sensitive password slots with AES-GCM during collecting/awaiting_confirmation, unseals only for submit, and redacts on completion', async () => {
    const storedSessions = new Map();
    const statefulStore = {
      getLatestActiveSession: vi.fn(async (uid) => {
        const active = Array.from(storedSessions.values()).filter(
          (s) => s.user_id === uid && !['completed', 'cancelled'].includes(s.status)
        );
        return active[active.length - 1] || null;
      }),
      getSessionById: vi.fn(async (id, uid) => {
        const s = storedSessions.get(id);
        return s && s.user_id === uid && !['completed', 'cancelled'].includes(s.status) ? s : null;
      }),
      createSession: vi.fn(async (payload) => {
        const rec = {
          id: payload.id,
          user_id: payload.userId,
          action_type: payload.actionType,
          entity_type: payload.entityType,
          status: payload.status || 'collecting',
          slots_json: JSON.stringify(payload.slots || {}),
          preview_json: payload.preview ? JSON.stringify(payload.preview) : null,
        };
        storedSessions.set(rec.id, rec);
        return rec;
      }),
      updateSession: vi.fn(async (id, patch) => {
        const rec = storedSessions.get(id);
        if (rec) {
          if (patch.status) rec.status = patch.status;
          if (patch.slots !== undefined) rec.slots_json = JSON.stringify(patch.slots);
          if (patch.preview !== undefined) rec.preview_json = JSON.stringify(patch.preview);
        }
        return patch;
      }),
      claimForSubmission: vi.fn(async (id) => {
        const rec = storedSessions.get(id);
        if (!rec || rec.status !== 'awaiting_confirmation') return false;
        rec.status = 'submitting';
        return true;
      }),
    };

    submitters.create_salesperson = vi.fn(async () => ({ id: 'sp-9', label: '王五' }));
    orchestrator = new AIActionOrchestrator({
      sessionStore: statefulStore,
      getActionAdapter,
      submitters,
      slotResolvers: {},
      extractActionSlots,
      slotEncryptionSecret: 'test-pepper-secret-for-aes-gcm',
    });

    // Turn 1: collecting（含 password 但缺 name）— 落库 slots_json 严禁明文密码
    const turn1 = await orchestrator.advance({
      userId: 'user-1',
      text: '新建销售员，密码：PlainSecretPassword123，门店：上海店',
    });
    expect(turn1.kind).toBe('slot_request');
    const recAfterTurn1 = storedSessions.get(turn1.payload.sessionId);
    expect(recAfterTurn1.status).toBe('collecting');
    expect(recAfterTurn1.slots_json).not.toContain('PlainSecretPassword123');
    expect(JSON.parse(recAfterTurn1.slots_json).password).toMatch(/^enc:aes-gcm-v1:/);

    // Turn 2: 补全 name -> awaiting_confirmation — slots_json 仍为密文，preview_json 脱敏为 [REDACTED]
    const turn2 = await orchestrator.advance({
      userId: 'user-1',
      text: '王五',
    });
    expect(turn2.kind).toBe('action_preview');
    expect(turn2.payload.summary.password).toBe('[REDACTED]');
    const recAfterTurn2 = storedSessions.get(turn1.payload.sessionId);
    expect(recAfterTurn2.status).toBe('awaiting_confirmation');
    expect(recAfterTurn2.slots_json).not.toContain('PlainSecretPassword123');
    expect(JSON.parse(recAfterTurn2.slots_json).password).toMatch(/^enc:aes-gcm-v1:/);
    expect(recAfterTurn2.preview_json).not.toContain('PlainSecretPassword123');
    expect(JSON.parse(recAfterTurn2.preview_json).summary.password).toBe('[REDACTED]');

    // Turn 3: 确认提交 — 仅在提交 submitter 前解密，落库终态覆写为 [REDACTED]
    const turn3 = await orchestrator.advance({
      userId: 'user-1',
      text: '确认',
      confirmation: true,
      sessionId: turn1.payload.sessionId,
    });
    expect(turn3.kind).toBe('action_submitted');
    expect(submitters.create_salesperson).toHaveBeenCalledWith(
      expect.objectContaining({
        name: '王五',
        store: '上海店',
        password: 'PlainSecretPassword123',
      })
    );
    const recAfterTurn3 = storedSessions.get(turn1.payload.sessionId);
    expect(recAfterTurn3.status).toBe('completed');
    expect(recAfterTurn3.slots_json).not.toContain('PlainSecretPassword123');
    expect(JSON.parse(recAfterTurn3.slots_json).password).toBe('[REDACTED]');
  });

  it('fails closed and refuses to persist plaintext password when encryption secret is missing', async () => {
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters: {
        create_salesperson: vi.fn(),
      },
      slotResolvers: {},
      extractActionSlots: () => ({ name: '王五', password: 'PlainSecretPassword123' }),
      slotEncryptionSecret: '',
    });

    await expect(
      orchestrator.advance({
        userId: 'user-1',
        text: '新建销售员 王五 密码 PlainSecretPassword123',
      })
    ).rejects.toMatchObject({ code: 'AI_ACTION_SECRET_MISSING' });

    expect(sessionStore.createSession).not.toHaveBeenCalled();
    expect(sessionStore.updateSession).not.toHaveBeenCalled();
  });

  it('prevents concurrent duplicate submissions using CAS claimForSubmission', async () => {
    let claimed = false;
    sessionStore.claimForSubmission = vi.fn(async () => {
      if (claimed) return false;
      claimed = true;
      return true;
    });
    sessionStore.getSessionById = vi.fn(async () => ({
      id: 'act-cas-1',
      user_id: 'user-1',
      action_type: 'create_customer',
      entity_type: 'customer',
      status: 'awaiting_confirmation',
      slots_json: JSON.stringify({ name: 'Alice' }),
      preview_json: JSON.stringify({ title: 'customer 创建预览' }),
    }));

    const [first, second] = await Promise.all([
      orchestrator.advance({ userId: 'user-1', text: '确认', confirmation: true, sessionId: 'act-cas-1' }),
      orchestrator.advance({ userId: 'user-1', text: '确认', confirmation: true, sessionId: 'act-cas-1' }),
    ]);

    expect(submitters.create_customer).toHaveBeenCalledTimes(1);
    const kinds = [first.kind, second.kind].sort();
    expect(kinds).toEqual(['action_conflict', 'action_submitted']);
  });

  it('supports explicit cancellation and cancels abandoned awaiting_confirmation sessions on unrelated chat', async () => {
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-cancel-1',
      user_id: 'user-1',
      action_type: 'create_salesperson',
      entity_type: 'salesperson',
      status: 'awaiting_confirmation',
      slots_json: JSON.stringify({ name: 'Bob', password: 'SecretPassword' }),
      preview_json: JSON.stringify({ title: 'preview' }),
    });

    const cancelled = await orchestrator.advance({
      userId: 'user-1',
      text: '取消',
      cancellation: true,
    });

    expect(cancelled.kind).toBe('action_cancelled');
    expect(sessionStore.updateSession).toHaveBeenCalledWith(
      'act-cancel-1',
      expect.objectContaining({
        status: 'cancelled',
        slots: expect.objectContaining({ password: '[REDACTED]' }),
      })
    );

    // Unrelated message cancels stale awaiting_confirmation session so a later "确认" won't fire it
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-stale-1',
      user_id: 'user-1',
      action_type: 'create_customer',
      entity_type: 'customer',
      status: 'awaiting_confirmation',
      slots_json: JSON.stringify({ name: 'Stale' }),
      preview_json: JSON.stringify({ title: 'preview' }),
    });

    const passthrough = await orchestrator.advance({
      userId: 'user-1',
      text: '今天订单统计是多少？',
      confirmation: false,
    });
    expect(passthrough).toBeNull();
    expect(sessionStore.updateSession).toHaveBeenCalledWith(
      'act-stale-1',
      expect.objectContaining({ status: 'cancelled' })
    );
  });

  it('cancels active session when permission is denied during resume', async () => {
    orchestrator = new AIActionOrchestrator({
      sessionStore,
      getActionAdapter,
      submitters,
      canAccessAction: async () => false,
    });
    sessionStore.getLatestActiveSession.mockResolvedValueOnce({
      id: 'act-denied-1',
      user_id: 'user-1',
      action_type: 'create_customer',
      entity_type: 'customer',
      status: 'awaiting_confirmation',
      slots_json: JSON.stringify({ name: 'Denied' }),
      preview_json: JSON.stringify({ title: 'preview' }),
    });

    const denied = await orchestrator.advance({
      userId: 'user-1',
      user: { id: 'user-1', role: 'viewer' },
      text: '确认',
      confirmation: true,
    });

    expect(denied.kind).toBe('action_denied');
    expect(denied.payload.sessionId).toBe('act-denied-1');
    expect(sessionStore.updateSession).toHaveBeenCalledWith(
      'act-denied-1',
      expect.objectContaining({ status: 'cancelled' })
    );
  });
});
