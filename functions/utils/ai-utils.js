/**
 * AI Provider 工具薄门面（严格单向依赖 `functions/ai/*`，零循环依赖）
 */
export {
  getModelHealthSnapshot,
  parseModels,
  resetModelHealthStatsForTests,
} from '../ai/model-policy.js';
export {
  callAI,
  callAIStream,
  callAIAuto,
  getRateLimitStatus,
  parseSSEChunk,
} from '../ai/provider-client.js';
export { SYSTEM_PROMPT } from '../api/utils/ai-prompts.js';
