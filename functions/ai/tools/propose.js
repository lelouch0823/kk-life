/**
 * LLM 提案型受控写工具（propose_*）
 * - 铁律：只做 OPA 鉴权、槽位解析、敏感槽位 AES-GCM 加密并写入 ai_action_sessions 草稿；
 *   绝不调用任何业务 submitter，绝不直接修改业务表。
 * - 物理隔离：内部使用 proposeOnly: true 的编排器（submitters 为空对象）。
 * - 单轮单提案：通过共享 proposalState 同步原子占位（在任何 await 之前置位），防止同一轮并发/多轮产生多个写草稿。
 * - 输出携带 __aiActionProposal 标记，由流式引擎发射既有 action_preview / slot_request SSE 事件渲染 AIChatActionPanel。
 */
import { z } from 'zod';
import { createActionOrchestrator, deriveContextActionSlots } from '../action-service.js';
import { getActionAdapterByActionType } from '../action-registry.js';

const ShortString = (max = 200) => z.string().trim().max(max).optional();
const RequiredText = (max = 200) => z.string().trim().min(1).max(max);

function pickAllowedSlots(schemaArgs, adapter) {
  const allowed = adapter?.allowedSlotFields || [
    ...(Array.isArray(adapter?.requiredSlots) ? adapter.requiredSlots : []),
    ...(Array.isArray(adapter?.optionalSlots) ? adapter.optionalSlots : []),
  ];
  const lookupHints = [
    'orderNo',
    'poNo',
    'transferNo',
    'customerName',
    'fromStore',
    'toStore',
    'sku',
    'variantQuery',
  ];
  const picked = {};
  for (const key of [...allowed, ...lookupHints]) {
    if (schemaArgs[key] !== undefined && schemaArgs[key] !== null && schemaArgs[key] !== '') {
      picked[key] = schemaArgs[key];
    }
  }
  return picked;
}

function makeProposalTool({
  name,
  actionType,
  permission,
  extraPermissions,
  description,
  parameters,
  argSchema,
}) {
  const adapter = getActionAdapterByActionType(actionType);
  return {
    name,
    domain: 'proposal',
    isProposal: true,
    actionType,
    permission,
    ...(Array.isArray(extraPermissions) ? { extraPermissions } : {}),
    globalOnly: false,
    description,
    parameters,
    argSchema,
    async execute(args, ctx) {
      const proposalState = ctx.proposalState || ctx.authzContext?.proposalState || null;
      // 同步原子占位（首个 await 之前完成），杜绝同轮并发产生多个草稿
      if (proposalState) {
        if (proposalState.claimed) {
          return {
            error: true,
            proposalAlreadyCreated: true,
            sessionId: proposalState.sessionId || null,
            message:
              '本轮对话已生成一份待处理写提案，单轮最多生成一个写草稿。请先引导用户确认或取消当前提案。',
          };
        }
        proposalState.claimed = true;
      }

      const releaseClaimIfNoDraft = () => {
        if (proposalState && !proposalState.sessionId) {
          proposalState.claimed = false;
        }
      };

      try {
        const envWithDB = {
          ...(ctx.c?.env || {}),
          ...(ctx.env || {}),
          DB: ctx.env?.DB || ctx.c?.env?.DB || ctx.db || ctx.repos?.db || null,
        };
        if (!envWithDB.DB && !ctx.repos?.actionSessionStore && !ctx.repos?.sessionStore) {
          releaseClaimIfNoDraft();
          return { error: true, message: 'AI 草稿会话存储不可用，暂时无法生成提案。' };
        }

        const repos = ctx.repos || {};
        const actionDeps = {};
        for (const key of [
          'customerRepo',
          'orderRepo',
          'productRepo',
          'variantRepo',
          'purchaseOrderRepo',
          'purchaseOrderService',
          'orderStateTransitionService',
          'storeRepo',
          'storeInventoryService',
        ]) {
          if (repos[key]) actionDeps[key] = repos[key];
        }
        const injectedSessionStore = repos.actionSessionStore || repos.sessionStore;
        if (injectedSessionStore) actionDeps.sessionStore = injectedSessionStore;

        const orchestrator = createActionOrchestrator({
          c: ctx.c || null,
          env: envWithDB,
          user: ctx.user,
          proposeOnly: true,
          deps: actionDeps,
        });

        let contextualSlots = {};
        try {
          const clientContext = ctx.authzContext?.clientContext || {};
          if (
            clientContext &&
            typeof clientContext === 'object' &&
            (clientContext.selectedType === 'product' || clientContext.selectedType === 'variant')
          ) {
            contextualSlots = await deriveContextActionSlots(clientContext, {
              productRepo: repos.productRepo,
              variantRepo: repos.variantRepo,
            });
          }
        } catch {
          contextualSlots = {};
        }

        const pickedSlots = pickAllowedSlots(args, adapter);
        const proposal = await orchestrator.proposeDraft({
          userId: String(ctx.user?.id || '').trim(),
          user: ctx.user,
          actionType,
          slots: pickedSlots,
          contextualSlots,
        });

        if (!proposal) {
          releaseClaimIfNoDraft();
          return { error: true, message: '无法识别该提案类型。' };
        }

        if (proposal.kind === 'action_preview' || proposal.kind === 'slot_request') {
          if (proposalState) {
            proposalState.sessionId = proposal.payload.sessionId || null;
          }
          return {
            __aiActionProposal: true,
            kind: proposal.kind,
            payload: proposal.payload,
            message:
              proposal.kind === 'action_preview'
                ? '已生成待确认预览卡片（尚未落库）。请明确告知用户：预览已展示在聊天面板中，必须由用户本人点击确认按钮（或本人回复“确认”）后才会正式执行。你不得声称已完成创建或修改。'
                : `已生成补充信息卡片（尚未落库），还需要用户补充以下信息：${(proposal.payload.missingSlots || []).join('、')}。请引导用户补充这些信息或点击卡片候选项。`,
          };
        }

        releaseClaimIfNoDraft();

        if (proposal.kind === 'action_denied') {
          return {
            error: true,
            permissionDenied: true,
            message: '当前账号没有执行该写操作的权限，请勿重复尝试。',
          };
        }
        if (proposal.kind === 'proposal_rejected') {
          return {
            error: true,
            proposalRejected: true,
            message: proposal.payload?.message || '提案参数未通过业务校验，请核对后重试。',
          };
        }
        return {
          error: true,
          proposalConflict: true,
          message: proposal.payload?.message || '当前存在正在提交或状态冲突的写操作，请稍后重试。',
        };
      } catch (err) {
        releaseClaimIfNoDraft();
        const status = Number(err?.statusCode ?? err?.status ?? 0);
        if (status === 400 || status === 403) {
          return { error: true, message: String(err?.message || '提案校验失败').slice(0, 200) };
        }
        return { error: true, message: '生成提案草稿失败，请稍后重试或前往对应管理页面操作。' };
      }
    },
  };
}

export const proposeTools = [
  makeProposalTool({
    name: 'propose_create_customer',
    actionType: 'create_customer',
    permission: 'orders:manage',
    description:
      '生成“创建客户档案”两阶段确认草稿（不落库）。调用后系统向用户展示预览或缺失字段卡片，须用户本人确认后才真正创建。适用于已明确要新建客户的指令；若需先查重客户或查订单再创建，先调用只读工具再调用本工具。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '客户姓名（必填）' },
        phone: { type: 'string', description: '手机号' },
        company: { type: 'string', description: '公司名称' },
        email: { type: 'string', description: '邮箱' },
        address: { type: 'string', description: '地址' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签列表' },
        remark: { type: 'string', description: '备注' },
      },
      required: ['name'],
    },
    argSchema: z
      .object({
        name: RequiredText(120).optional(),
        phone: ShortString(30),
        company: ShortString(120),
        email: ShortString(120),
        address: ShortString(300),
        tags: z.union([z.array(z.string().max(40)).max(20), z.string().max(200)]).optional(),
        remark: ShortString(500),
      })
      .passthrough(),
  }),
  makeProposalTool({
    name: 'propose_create_order',
    actionType: 'create_order',
    permission: 'orders:manage',
    description:
      '生成“创建订单”两阶段确认草稿（不落库）。先用 searchProducts / searchVariants 查得真实 productId / variantId，确认销售员 salespersonId 后调用。系统展示预览卡片，须用户本人确认后才创建订单。',
    parameters: {
      type: 'object',
      properties: {
        productName: {
          type: 'string',
          description: '商品名称或关键词（未提供 productId 时用于检索）',
        },
        productId: { type: 'string', description: '商品ID（建议先搜索商品获得）' },
        variantId: { type: 'string', description: '变体ID（可选）' },
        salespersonId: { type: 'string', description: '销售员ID或姓名（必填）' },
        quantity: { type: 'number', description: '订购数量' },
        color: { type: 'string', description: '颜色' },
        size: { type: 'string', description: '尺码' },
        sku: { type: 'string', description: 'SKU编码' },
        remark: { type: 'string', description: '备注' },
        deadline: { type: 'string', description: '交期（YYYY-MM-DD）' },
        status: {
          type: 'string',
          description: '初始状态（仅允许 pending 或 confirmed，默认 pending）',
        },
      },
      required: ['productName', 'salespersonId'],
    },
    argSchema: z
      .object({
        productName: RequiredText(200).optional(),
        salespersonId: RequiredText(120).optional(),
        productId: ShortString(120),
        variantId: ShortString(120),
        quantity: z.number().int().min(1).max(999999).optional(),
        color: ShortString(60),
        size: ShortString(60),
        sku: ShortString(80),
        remark: ShortString(500),
        deadline: ShortString(40),
        status: ShortString(30),
      })
      .passthrough(),
  }),
  makeProposalTool({
    name: 'propose_create_product',
    actionType: 'create_product',
    permission: 'products:manage',
    description:
      '生成“创建商品主档（含变体）”两阶段确认草稿（不落库）。必须提供商品名称、币种及至少一个包含规格 options_values、售价 price、成本 cost_price、库存 stock_quantity 的变体。须用户本人确认后才创建。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '商品名称（必填）' },
        currency: { type: 'string', description: '币种（如 CNY、USD，必填）' },
        spu: { type: 'string', description: 'SPU 编码' },
        brand: { type: 'string', description: '品牌' },
        category: { type: 'string', description: '分类' },
        description: { type: 'string', description: '商品描述' },
        variants: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              options_values: {
                type: 'object',
                description: '规格键值对，如 {"颜色":"红","尺码":"M"}',
              },
              price: { type: 'number', description: '售价' },
              cost_price: { type: 'number', description: '成本价' },
              stock_quantity: { type: 'number', description: '初始库存' },
            },
          },
          description: '变体列表（至少 1 个）',
        },
      },
      required: ['name', 'currency', 'variants'],
    },
    argSchema: z
      .object({
        name: RequiredText(120).optional(),
        currency: RequiredText(20).optional(),
        spu: ShortString(80),
        brand: ShortString(80),
        category: ShortString(80),
        description: ShortString(1000),
        variants: z.array(z.record(z.string(), z.any())).max(50).optional(),
      })
      .passthrough(),
  }),
  makeProposalTool({
    name: 'propose_create_purchase_order',
    actionType: 'create_purchase_order',
    permission: 'products:manage',
    description:
      '生成“创建采购单”两阶段确认草稿（不落库）。支持 manual 模式（提供 items 列表，每项含 variant_query 或 product_id+variant_id、quantity，可先调用 getInventoryDashboard 或 searchVariants 查出真实变体）或 from_orders 模式（提供订单号列表 order_ids）。生成后须用户本人确认才创建。',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          description:
            '创建方式：manual（手动按明细采购）或 from_orders（按预订单合并采购），默认 manual',
        },
        items: {
          type: 'array',
          description: 'manual 模式采购明细列表',
          items: {
            type: 'object',
            properties: {
              variant_query: {
                type: 'string',
                description: '变体SKU/名称/编码关键字（用于后端解析真实变体）',
              },
              product_id: { type: 'string', description: '商品ID（若已知）' },
              variant_id: { type: 'string', description: '变体ID（若已知）' },
              quantity: { type: 'number', description: '采购数量（正整数）' },
              unit_cost: { type: 'number', description: '采购单价（可选）' },
            },
          },
        },
        order_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'from_orders 模式的订单ID或订单号（ORD-...）列表',
        },
        remark: { type: 'string', description: '备注' },
        currency: { type: 'string', description: '币种（如 CNY）' },
        allocation_method: { type: 'string', description: '成本分摊方式' },
        estimated_shipping_cost: { type: 'number', description: '预计运费' },
        estimated_tariff_cost: { type: 'number', description: '预计关税' },
      },
    },
    argSchema: z
      .object({
        mode: z.string().trim().max(30).optional(),
        items: z.array(z.record(z.string(), z.any())).max(50).optional(),
        order_ids: z.array(z.string().max(120)).max(90).optional(),
        remark: ShortString(500),
        currency: ShortString(20),
        allocation_method: ShortString(40),
        estimated_shipping_cost: z.number().nonnegative().optional(),
        estimated_tariff_cost: z.number().nonnegative().optional(),
      })
      .passthrough(),
  }),
  makeProposalTool({
    name: 'propose_create_salesperson',
    actionType: 'create_salesperson',
    permission: 'users:write',
    description:
      '生成“创建销售员账号”两阶段确认草稿（不落库，密码经 AES-GCM 加密存储且预览脱敏显示 [REDACTED]）。门店店长只能在本管辖门店创建销售员。须用户本人确认后才创建。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '销售员姓名（必填）' },
        password: {
          type: 'string',
          description: '初始登录密码，至少 6 位（必填，敏感字段加密保存）',
        },
        store: { type: 'string', description: '归属门店名称或ID（门店店长默认其授权门店）' },
        phone: { type: 'string', description: '手机号' },
      },
      required: ['name', 'password'],
    },
    argSchema: z
      .object({
        name: RequiredText(100).optional(),
        password: z.string().min(6).max(128).optional(),
        store: ShortString(120),
        phone: ShortString(30),
      })
      .passthrough(),
  }),
  makeProposalTool({
    name: 'propose_add_customer_communication',
    actionType: 'add_customer_communication',
    permission: 'orders:manage',
    description:
      '生成“添加客户跟进沟通记录”两阶段确认草稿（不落库）。customerId 可传客户UUID或精确客户姓名（后端按门店权限解析）。校验客户在当前授权门店范围内可见，须用户本人确认后才写入。',
    parameters: {
      type: 'object',
      properties: {
        customerId: { type: 'string', description: '客户ID（UUID）或精确客户姓名（必填）' },
        content: { type: 'string', description: '沟通内容详情（必填）' },
        type: {
          type: 'string',
          description:
            '沟通类型：note（备注，默认）、call（电话）、email（邮件）、meeting（会议）、wechat（微信）、other（其他）',
        },
      },
      required: ['customerId', 'content'],
    },
    argSchema: z
      .object({
        customerId: RequiredText(120).optional(),
        content: RequiredText(2000).optional(),
        type: z.enum(['note', 'call', 'email', 'meeting', 'wechat', 'other']).optional(),
      })
      .passthrough(),
  }),
  makeProposalTool({
    name: 'propose_transition_order_status',
    actionType: 'transition_order_status',
    permission: 'orders:manage',
    description:
      '生成“单笔订单状态流转”两阶段确认草稿（不落库）。orderId 可传订单UUID或订单号（ORD-...）。预览卡明示订单号、当前状态 → 目标状态及库存预留影响；禁止流转为作废（void）终态。须用户本人确认后才执行原子状态机流转。',
    parameters: {
      type: 'object',
      properties: {
        orderId: { type: 'string', description: '订单ID（UUID）或订单号 ORD-...（必填）' },
        targetStatus: {
          type: 'string',
          description:
            '目标状态：confirmed（确认）、production（生产）、shipping（运输）、arrived（到货）、fulfilled（完成）、pending（待处理）等合法后继状态，禁止 void',
        },
        note: { type: 'string', description: '流转备注或原因' },
      },
      required: ['orderId', 'targetStatus'],
    },
    argSchema: z
      .object({
        orderId: RequiredText(120).optional(),
        targetStatus: RequiredText(40).optional(),
        note: ShortString(500),
      })
      .passthrough(),
  }),
  makeProposalTool({
    name: 'propose_transition_purchase_order_status',
    actionType: 'transition_purchase_order_status',
    permission: 'products:manage',
    description:
      '生成“单张采购单状态流转”两阶段确认草稿（不落库）。purchaseOrderId 可传采购单UUID或采购单号（PO-...）。严格遵循采购状态机（draft→ordered/cancelled、ordered→shipping/cancelled、shipping→arrived、arrived→completed）与整单资源锁，须用户本人确认后执行。',
    parameters: {
      type: 'object',
      properties: {
        purchaseOrderId: {
          type: 'string',
          description: '采购单ID（UUID）或采购单号 PO-...（必填）',
        },
        targetStatus: {
          type: 'string',
          description:
            '目标状态：ordered（已下单）、shipping（运输中）、arrived（已到货）、completed（已完成）、cancelled（已取消）',
        },
      },
      required: ['purchaseOrderId', 'targetStatus'],
    },
    argSchema: z
      .object({
        purchaseOrderId: RequiredText(120).optional(),
        targetStatus: RequiredText(40).optional(),
      })
      .passthrough(),
  }),
  makeProposalTool({
    name: 'propose_create_store_transfer',
    actionType: 'create_store_transfer',
    permission: 'orders:manage',
    extraPermissions: ['stores:read'],
    description:
      '生成“发起门店调拨单”两阶段确认草稿（不落库）。fromStoreId/toStoreId 支持门店UUID、编码或名称，variantId 支持变体UUID或SKU关键字。预览明示调出仓、调入仓、变体及数量并校验库存充足，须用户本人确认后才创建调拨单。',
    parameters: {
      type: 'object',
      properties: {
        fromStoreId: { type: 'string', description: '调出门店ID、编码或名称（必填）' },
        toStoreId: {
          type: 'string',
          description: '调入门店ID、编码或名称（必填，不能与调出门店相同）',
        },
        variantId: { type: 'string', description: '商品变体ID或SKU编码（必填）' },
        quantity: { type: 'number', description: '调拨数量（正整数，必填）' },
        note: { type: 'string', description: '调拨备注' },
      },
      required: ['fromStoreId', 'toStoreId', 'variantId', 'quantity'],
    },
    argSchema: z
      .object({
        fromStoreId: RequiredText(120).optional(),
        toStoreId: RequiredText(120).optional(),
        variantId: RequiredText(120).optional(),
        quantity: z.union([z.number(), z.string()]).optional(),
        note: ShortString(300),
      })
      .passthrough(),
  }),
  makeProposalTool({
    name: 'propose_transition_store_transfer',
    actionType: 'transition_store_transfer',
    permission: 'orders:manage',
    extraPermissions: ['stores:read'],
    description:
      '生成“门店调拨单审批/发货/签收/取消流转”两阶段确认草稿（不落库）。transferId 支持调拨单UUID或调拨单号（TRF-...）；action 支持 approve（审批通过）、dispatch（确认发货并扣减调出仓现货）、receive（确认签收并增加调入仓现货）、cancel（取消调拨单，可附 cancelReason）。严格按调出仓/调入仓归属与调拨状态机校验，预览明示库存影响，须用户本人确认后才执行。',
    parameters: {
      type: 'object',
      properties: {
        transferId: { type: 'string', description: '调拨单UUID或调拨单号 TRF-...（必填）' },
        transferNo: { type: 'string', description: '调拨单号 TRF-...（与 transferId 二选一）' },
        action: {
          type: 'string',
          enum: ['approve', 'dispatch', 'receive', 'cancel'],
          description: '流转动作：approve 审批通过 / dispatch 发货 / receive 签收 / cancel 取消',
        },
        cancelReason: { type: 'string', description: '取消原因（action 为 cancel 时可选填写）' },
      },
      required: ['action'],
    },
    argSchema: z
      .object({
        transferId: RequiredText(120).optional(),
        action: RequiredText(40).optional(),
        cancelReason: ShortString(300),
      })
      .passthrough(),
  }),
];
