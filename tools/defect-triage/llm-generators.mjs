/**
 * tools/defect-triage/llm-generators.mjs
 *
 * 默认的 LLM 驱动 TDD 生成器（仅在显式配置 aiClient 时启用；测试均可直接注入生成器回调）。
 * 输出契约：`{ files: [{ path, content }] }` 或文件数组，交由 sandbox 严格做路径/阶段/保护规则校验。
 */

import { extractJsonObjectOrArray } from './ai-client.mjs';
import { withAbortTimeout } from './async-utils.mjs';
import { DEFAULT_MAX_CHANGED_FILES } from './protected-paths.mjs';

const MAX_LLM_RETURNED_FILES = DEFAULT_MAX_CHANGED_FILES * 4;

function parseFilesFromModelOutput(text) {
  const extracted = extractJsonObjectOrArray(text);
  let files = null;
  if (extracted.ok && Array.isArray(extracted.value)) {
    files = extracted.value;
  } else if (extracted.ok && extracted.value && Array.isArray(extracted.value.files)) {
    files = extracted.value.files;
  }
  if (!files) {
    throw new Error('LLM 未返回合法的 files JSON 数组');
  }
  if (files.length > MAX_LLM_RETURNED_FILES) {
    throw new Error('LLM 返回文件数量超出上限');
  }
  return files;
}

export function createLlmSandboxGenerators({ aiClient, timeoutMs = 60000 } = {}) {
  if (typeof aiClient !== 'function') {
    throw new Error('createLlmSandboxGenerators requires aiClient function');
  }

  async function callJson(messages) {
    return withAbortTimeout(
      async ({ signal }) => {
        const text = await aiClient(messages, { signal, timeoutMs });
        return parseFilesFromModelOutput(text);
      },
      timeoutMs,
      'llm sandbox generator'
    );
  }

  const generateReproductionTests = async ({ ticket, rootCauseCard, attempt, previousFailure }) => {
    const messages = [
      {
        role: 'system',
        content: [
          '你是 TDD 测试工程师。请为给定缺陷编写能在「未修复代码上失败、修复后通过」的 Vitest 单元测试。',
          '严格约束：',
          '1. 只编写测试文件，路径必须形如 test/__tests__/defect-triage-repro.test.js 或其他 .test.js 测试文件；严禁修改或返回任何业务源码、配置、迁移、policy 或 workflow 文件。',
          '2. 测试必须针对真实业务模块（可直接 import 仓库中已有的源文件相对路径），断言正确业务预期，禁止写永远失败的假测试（如 expect(1).toBe(2)），禁止 .skip/.only。',
          '3. 只返回 JSON 对象：{"files":[{"path":"test/__tests__/repro.test.js","content":"完整文件内容"}]}，不要 Markdown 围栏。',
        ].join('\n'),
      },
      {
        role: 'user',
        content: JSON.stringify(
          {
            ticket: { title: ticket.title, body: ticket.body, ticketId: ticket.ticketId },
            rootCause: rootCauseCard,
            attempt,
            previousFailure,
          },
          null,
          2
        ),
      },
    ];
    return callJson(messages);
  };

  const generateFixPatch = async ({ ticket, rootCauseCard, attempt, previousFailure }) => {
    const messages = [
      {
        role: 'system',
        content: [
          '你是资深后端/前端修复工程师。根据已人工确认的根因卡与复现失败信息，生成最小修复补丁（完整文件内容）。',
          '严格约束：',
          '1. 只返回业务源代码文件（.js/.ts/.vue 等非测试文件），路径相对于仓库根目录；严禁返回或修改任何测试文件、policy/**、migrations/**、.github/**、scripts/**、package.json、锁文件、wrangler 配置或 .env*。',
          '2. 只修改根因卡 recommendedFixScope / candidateFiles 指向的必要文件，禁止重构无关逻辑、禁止引入新 npm 依赖。',
          '3. 只返回 JSON 对象：{"files":[{"path":"functions/.../file.js","content":"修改后的完整文件内容"}]}，不要 Markdown 围栏。',
        ].join('\n'),
      },
      {
        role: 'user',
        content: JSON.stringify(
          {
            ticket: { title: ticket.title, ticketId: ticket.ticketId },
            rootCause: rootCauseCard,
            attempt,
            previousFailure,
          },
          null,
          2
        ),
      },
    ];
    return callJson(messages);
  };

  return { generateReproductionTests, generateFixPatch };
}
