/**
 * AI 工具执行器（Fail-Closed 统一网关壳层）
 * - 工具定义单一真源位于 functions/ai/tools/registry.js（一处定义，四处派生）
 * - 强制要求认证主体与 OPA + resolveActionScope 动作级作用域鉴权
 * - 全部工具执行前经注册表对应 Zod argSchema 严格校验
 * - 缺少 canViewCost 时自动剥离全部成本字段；始终剥离密码/密钥等敏感字段
 */
import { aiLogger } from '../ai/logger.js';
import {
  AI_TOOL_PERMISSIONS,
  GLOBAL_ONLY_AI_TOOLS,
  TOOL_ARG_SCHEMAS,
  checkToolAccess,
  getToolDefinition,
  getToolRequiredPermission,
  resolveToolGatewayScope,
} from '../ai/tools/registry.js';
import { stripCostFieldsRecursive, stripSecretsRecursive } from '../ai/tools/_shared.js';

export { AI_TOOL_PERMISSIONS, GLOBAL_ONLY_AI_TOOLS, TOOL_ARG_SCHEMAS };

export function getAIToolRequiredPermission(name) {
  return getToolRequiredPermission(name);
}

export async function canUseAITool(name, user) {
  return checkToolAccess(name, user);
}

export async function filterAIToolsForUser(tools = [], user = null) {
  const entries = await Promise.all(
    (Array.isArray(tools) ? tools : []).map(async (tool) => {
      const name = tool?.function?.name;
      if (!name) return null;
      return (await canUseAITool(name, user)) ? tool : null;
    })
  );
  return entries.filter(Boolean);
}

function isSafeDomainError(err) {
  const status = Number(err?.statusCode ?? err?.status ?? 0);
  return (
    status === 400 ||
    status === 403 ||
    status === 404 ||
    status === 409 ||
    status === 413 ||
    status === 422 ||
    status === 429 ||
    status === 503
  );
}

/**
 * 执行 AI 工具调用（强制 Fail-Closed 鉴权 + Zod 参数校验 + 作用域/脱敏保护）
 * @param {string} name - 工具名称
 * @param {Object} args - 工具参数
 * @param {Object} repos - 仓库实例集合（必须携带 authzContext 或 authzUser）
 * @returns {Promise<any>} 工具执行结果
 */
export async function executeAITool(name, args, repos) {
  const authzContext = repos?.authzContext || null;
  const authzUser = authzContext?.user || repos?.authzUser || null;

  if (!authzUser || authzContext?.disableTools === true) {
    return { error: true, message: 'AI tool permission denied' };
  }

  const allowedTools = authzContext?.allowedToolNames;
  if (allowedTools) {
    const isWhitelisted =
      allowedTools instanceof Set
        ? allowedTools.has(name)
        : Array.isArray(allowedTools) && allowedTools.includes(name);
    if (!isWhitelisted) {
      return { error: true, message: 'AI tool permission denied' };
    }
  }

  const def = getToolDefinition(name);
  if (!def) {
    return { error: true, message: 'AI tool permission denied' };
  }

  const allowed = await canUseAITool(def, authzUser);
  if (!allowed) {
    return { error: true, message: 'AI tool permission denied' };
  }

  // 动作级作用域单一真源：严禁复用请求级粗粒度 dataScope 防止组合角色跨门店提权
  const dataScope = await resolveToolGatewayScope(def, authzUser);
  if (!dataScope || dataScope.mode === 'none') {
    return { error: true, message: 'AI tool scope denied' };
  }
  if (dataScope.mode === 'stores' && def.globalOnly) {
    return { error: true, message: 'AI tool scope denied' };
  }

  const scopedStoreIds = dataScope.mode === 'stores' ? dataScope.storeIds || [] : null;
  // 调用方仅允许收紧成本字段可见性（取交集），严禁放宽权限上限
  const callerScope = authzContext?.dataScope || repos?.dataScope || null;
  const callerCanViewCost =
    callerScope && typeof callerScope.canViewCost === 'boolean' ? callerScope.canViewCost : true;
  const canViewCost = Boolean(dataScope.canViewCost) && callerCanViewCost;
  const actorCreators =
    scopedStoreIds && authzUser?.id ? [String(authzUser.id).trim()].filter(Boolean) : [];

  const normalizedInput = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const parsed = def.argSchema.safeParse(normalizedInput);
  if (!parsed.success) {
    const issues = parsed.error?.issues?.map((i) => `${i.path.join('.')}: ${i.message}`) || [];
    aiLogger.warn('[AI Tool]', {
      event: 'invalid_tool_arguments',
      name,
      issues,
    });
    return { error: true, message: '工具参数格式无效' };
  }

  const finalize = (payload) => {
    const clean = stripSecretsRecursive(payload);
    return canViewCost ? clean : stripCostFieldsRecursive(clean);
  };

  try {
    const result = await def.execute(parsed.data, {
      repos: repos || {},
      user: authzUser,
      authzContext,
      dataScope,
      scopedStoreIds,
      canViewCost,
      actorCreators,
      db: repos?.db || authzContext?.db || null,
      c: authzContext?.c || repos?.c || null,
      env: authzContext?.env || repos?.env || null,
      proposalState: authzContext?.proposalState || repos?.proposalState || null,
      imageUrls: authzContext?.imageUrls || repos?.imageUrls || [],
    });
    return finalize(result);
  } catch (err) {
    if (isSafeDomainError(err)) {
      const status = Number(err?.statusCode ?? err?.status);
      aiLogger.warn('[AI Tool]', {
        event: 'tool_domain_rejected',
        name,
        status,
      });
      return finalize({
        error: true,
        message: String(err?.message || '请求被拒绝').slice(0, 200),
        statusCode: status,
        ...(err?.code ? { code: String(err.code).slice(0, 64) } : {}),
      });
    }
    aiLogger.error('[AI Tool]', {
      event: 'tool_execution_error',
      name,
      message: err?.message || String(err),
    });
    return { error: true, message: '工具执行失败，请稍后重试' };
  }
}
