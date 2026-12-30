/**
 * M4 + L1 回归验证：
 * - resolveVisionToolsCandidateModel 兼容 AI_MODEL 单模型配置，并跳过冷却熔断中的首位模型
 * - prepareAIRequest 的 visionToolsEnabled 与活跃候选模型能力一致
 * - allowedActions 从 listActionAdapters() 派生并校验 extraPermissions
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { filterMock } = vi.hoisted(() => ({
  filterMock: vi.fn(async (tools) => tools),
}));

vi.mock('../../utils/ai-tool-executor.js', () => ({
  filterAIToolsForUser: (tools, user) => filterMock(tools, user),
  executeAITool: vi.fn(),
}));

import { prepareAIRequest, resolveVisionToolsCandidateModel } from '../ai-request-preparer.js';
import { markModelRateLimited, resetModelHealthStatsForTests } from '../../ai/model-policy.js';

const STORE_MANAGER_A = {
  id: 'u-sm-a',
  role: 'store_manager',
  assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: 'store-A' }],
};

const IMAGE_MESSAGES = [
  {
    role: 'user',
    content: [
      { type: 'text', text: '帮我看看这个款式' },
      { type: 'image_url', image_url: { url: 'https://cdn.example.com/a.png' } },
    ],
  },
];

function fakeC() {
  return {
    env: {},
    get: (k) => (k === 'user' ? STORE_MANAGER_A : null),
    req: { raw: { signal: undefined } },
  };
}

describe('M4: visionToolsEnabled 模型解析与熔断感知', () => {
  beforeEach(() => {
    resetModelHealthStatsForTests();
    filterMock.mockReset();
    filterMock.mockImplementation(async (tools) => tools);
  });

  afterEach(() => {
    resetModelHealthStatsForTests();
  });

  it('仅配置 AI_MODEL 单模型时正确识别 vision+tools 能力', async () => {
    expect(resolveVisionToolsCandidateModel({ AI_MODEL: 'gpt-4o' })).toBe('gpt-4o');

    const ctx = await prepareAIRequest({
      body: { messages: IMAGE_MESSAGES },
      runtimeEnv: { AI_MODEL: 'gpt-4o', AI_TELEMETRY_ENABLED: 'false' },
      user: STORE_MANAGER_A,
      c: fakeC(),
      routeType: 'stream',
      db: {},
    });
    expect(ctx.visionToolsEnabled).toBe(true);
    expect(ctx.visionFirst).toBe(true);
    expect(String(ctx.messages[0].content)).toContain('<visual_assist_mode>');
    ctx.requestContext?.dispose?.();
  });

  it('AI_MODELS 首位白名单模型处于冷却熔断时，候选解析切到下一可用模型并回退纯视觉模式', async () => {
    const runtimeEnv = {
      AI_MODELS: 'gpt-4o, deepseek-v3',
      AI_TELEMETRY_ENABLED: 'false',
    };
    expect(resolveVisionToolsCandidateModel(runtimeEnv)).toBe('gpt-4o');

    markModelRateLimited('gpt-4o');
    expect(resolveVisionToolsCandidateModel(runtimeEnv)).toBe('deepseek-v3');

    const ctx = await prepareAIRequest({
      body: { messages: IMAGE_MESSAGES },
      runtimeEnv,
      user: STORE_MANAGER_A,
      c: fakeC(),
      routeType: 'stream',
      db: {},
    });
    expect(ctx.visionToolsEnabled).toBe(false);
    expect(String(ctx.messages[0].content)).toContain('<vision_first_mode>');
    expect(String(ctx.messages[0].content)).not.toContain('<visual_assist_mode>');
    ctx.requestContext?.dispose?.();
  });
});

describe('L1: allowedActions 从 listActionAdapters 动态派生且校验 extraPermissions', () => {
  beforeEach(() => {
    resetModelHealthStatsForTests();
    filterMock.mockReset();
    // 仅返回只读工具使 hasProposalTools=false，从而触发 prompt 中列出 allowedActions 标签的兜底分支
    filterMock.mockImplementation(async () => [
      { type: 'function', function: { name: 'searchProducts', parameters: { type: 'object' } } },
    ]);
  });

  it('派生包含 4 个新动作的实体标签，非管辖/无权限动作不出现', async () => {
    const ctx = await prepareAIRequest({
      body: { messages: [{ role: 'user', content: '你好' }] },
      runtimeEnv: { AI_TELEMETRY_ENABLED: 'false', AI_ENABLE_PROMPT_INJECTION_CHECK: 'false' },
      user: STORE_MANAGER_A,
      c: fakeC(),
      routeType: 'chat',
      db: {},
    });
    const prompt = String(ctx.messages[0].content);
    const rule4Line = prompt.split('\n').find((line) => line.startsWith('4. **'));
    expect(rule4Line).toBeTruthy();
    expect(rule4Line).toContain('门店调拨单'); // orders:manage + stores:read 双权限齐备
    expect(rule4Line).toContain('订单状态流转');
    expect(rule4Line).toContain('客户沟通记录');
    expect(rule4Line).toContain('销售员账号'); // store_manager 具备 users:write
    expect(rule4Line).not.toContain('采购单状态流转'); // store_manager 无 products:manage
    ctx.requestContext?.dispose?.();
  });
});
