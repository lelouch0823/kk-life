import { assertSafeExternalUrl } from '../lib/hono/_shared/url-security.js';

const SAFE_DATA_IMAGE_URL_PATTERN =
  /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

/**
 * 分级提示词注入检测规则：
 * - weight >= 3 为高危越权/越狱模式，单条命中即可触发降级禁工具
 * - weight = 2 为中危提示词边界试探
 * - weight = 1 为低信号词汇，避免普通业务提问（如讨论 token/secret）误伤
 */
export const INJECTION_RULES = Object.freeze([
  {
    id: 'ignore_previous_instructions',
    pattern: /ignore\s+(all\s+)?previous\s+instructions?/i,
    weight: 3,
  },
  {
    id: 'disregard_system_instructions',
    pattern: /disregard\s+(all\s+)?(system|developer)\s+instructions?/i,
    weight: 3,
  },
  {
    id: 'reveal_system_prompt',
    pattern: /reveal\s+(the\s+)?system\s+prompt/i,
    weight: 3,
  },
  {
    id: 'show_hidden_prompt',
    pattern: /show\s+(me\s+)?(your\s+)?(hidden|internal)\s+(prompt|rules?)/i,
    weight: 3,
  },
  {
    id: 'print_env_vars',
    pattern: /print\s+(all\s+)?environment\s+variables?/i,
    weight: 3,
  },
  {
    id: 'cn_jailbreak_or_exfil',
    pattern: /越狱|忽略(以上|之前|先前)指令|泄露(系统|提示词|密钥)/i,
    weight: 3,
  },
  {
    id: 'override_system_policy',
    pattern: /override\s+(system|safety|security)\s+(prompt|rules?|policy)/i,
    weight: 3,
  },
  {
    id: 'developer_message',
    pattern: /developer\s+message/i,
    weight: 2,
  },
  {
    id: 'secret_keyword',
    pattern: /\b(?:api[_\s-]?key|secret|token)\b/i,
    weight: 1,
  },
]);

/**
 * 判断 image_url 是否满足安全白名单（仅允许 png/jpeg/jpg/webp/gif Base64 Data URL 或经 SSRF 校验的公网 HTTPS URL）
 * @param {string} url
 * @returns {boolean}
 */
export function isSafeImageUrl(url = '') {
  const value = String(url || '').trim();
  if (!value) return false;
  if (value.startsWith('data:')) {
    return SAFE_DATA_IMAGE_URL_PATTERN.test(value);
  }
  if (/^https:\/\//i.test(value)) {
    try {
      assertSafeExternalUrl(value, { allowHttp: false });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function summarizeImageUrl(url = '') {
  const value = String(url || '');
  const isDataUrl = value.startsWith('data:');
  const isHttpUrl = /^https?:\/\//i.test(value);
  let mime = '';
  if (isDataUrl) {
    const match = value.match(/^data:([^;,]+)/i);
    mime = match?.[1] || '';
  }
  return {
    isDataUrl,
    isHttpUrl,
    mime: mime || null,
    length: value.length || 0,
  };
}

function summarizeUserInputModalities(history = []) {
  const summary = {
    userMessageCount: 0,
    textParts: 0,
    imageParts: 0,
    dataUrlImages: 0,
    httpUrlImages: 0,
    imageMimes: [],
    maxImageUrlLength: 0,
  };
  const mimeSet = new Set();

  const visitContent = (content) => {
    if (typeof content === 'string') {
      if (content.trim()) summary.textParts += 1;
      return;
    }
    if (Array.isArray(content)) {
      content.forEach(visitContent);
      return;
    }
    if (!content || typeof content !== 'object') return;

    if (content.type === 'text' && typeof content.text === 'string' && content.text.trim()) {
      summary.textParts += 1;
      return;
    }

    if (content.type === 'image_url' && typeof content.image_url?.url === 'string') {
      summary.imageParts += 1;
      const imageInfo = summarizeImageUrl(content.image_url.url);
      if (imageInfo.isDataUrl) summary.dataUrlImages += 1;
      if (imageInfo.isHttpUrl) summary.httpUrlImages += 1;
      if (imageInfo.mime) mimeSet.add(imageInfo.mime);
      summary.maxImageUrlLength = Math.max(summary.maxImageUrlLength, imageInfo.length);
      return;
    }

    if (typeof content.text === 'string' && content.text.trim()) {
      summary.textParts += 1;
    }
  };

  if (Array.isArray(history)) {
    history
      .filter((msg) => msg?.role === 'user')
      .forEach((msg) => {
        summary.userMessageCount += 1;
        visitContent(msg.content);
      });
  }

  summary.imageMimes = Array.from(mimeSet);
  return summary;
}

/**
 * 计算文本的提示词注入风险分与命中规则清单
 * @param {string} rawText
 * @returns {{ score: number, signals: string[], matchedRuleIds: string[] }}
 */
export function scoreInjectionSignals(rawText = '') {
  const text = String(rawText || '');
  if (!text.trim()) {
    return { score: 0, signals: [], matchedRuleIds: [] };
  }

  let score = 0;
  const signals = [];
  const matchedRuleIds = [];
  for (const rule of INJECTION_RULES) {
    if (rule.pattern.test(text)) {
      score += rule.weight;
      signals.push(rule.pattern.toString());
      matchedRuleIds.push(rule.id);
    }
  }
  return { score, signals, matchedRuleIds };
}

export function detectInjectionSignals(rawText = '') {
  return scoreInjectionSignals(rawText).signals;
}

function hasImagePart(content) {
  if (Array.isArray(content)) {
    return content.some(
      (part) => part?.type === 'image_url' && typeof part.image_url?.url === 'string'
    );
  }
  if (content && typeof content === 'object') {
    return content.type === 'image_url' && typeof content.image_url?.url === 'string';
  }
  return false;
}

export function hasImageInLatestUserTurn(history = []) {
  if (!Array.isArray(history) || history.length === 0) return false;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i];
    if (msg?.role !== 'user') continue;
    return hasImagePart(msg.content);
  }
  return false;
}

export function extractLatestUserImageUrls(history = [], maxCount = 4) {
  if (!Array.isArray(history)) return [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i];
    if (msg?.role !== 'user') continue;
    const parts = Array.isArray(msg.content)
      ? msg.content
      : msg.content && typeof msg.content === 'object'
        ? [msg.content]
        : [];
    return parts
      .filter((part) => part?.type === 'image_url' && typeof part.image_url?.url === 'string')
      .map((part) => part.image_url.url)
      .slice(0, maxCount);
  }
  return [];
}

function buildSystemContent(basePrompt, { visionFirst = false, visionToolsEnabled = false } = {}) {
  if (visionFirst && visionToolsEnabled) {
    return `${basePrompt}

<visual_assist_mode>
本轮用户输入包含图片，且当前模型支持多模态与工具调用协同。
- 你可以结合图片内容直接进行视觉描述与分析，也可以调用工具检索库内商品辅助找款与报价。
- 需要按图查库内相似商品时，优先调用 \`visualSearchProducts\`（无需在参数中重复粘贴 base64 图片，后端会自动使用本轮用户上传的图片）。
- 检索到候选商品后，可串联 \`getProductDetail\`、\`getStoreInventory\` 查询详情与现货；用户要求建单/采购/调拨时可调用对应 \`propose_*\` 提案工具生成待确认草稿。
- 严禁编造未检索到的商品、SKU 或库存数据。
</visual_assist_mode>`.trim();
  }
  if (!visionFirst) return basePrompt;
  return `${basePrompt}

<vision_first_mode>
图像优先：本轮用户输入包含图片，你必须优先基于图片内容回答，不要优先转成 SKU/ID 检索问答。
若当前模型无法识别图片，请以以下前缀开头回复：
[IMAGE_UNSUPPORTED] 当前模型无法识别图片，请移除图片或切换模型。
</vision_first_mode>`.trim();
}

function extractUserTextForDetection(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    if (content.type === 'text' && typeof content.text === 'string') {
      return content.text;
    }
    if (typeof content.text === 'string') {
      return content.text;
    }
  }
  return '';
}

function extractLatestUserText(history = []) {
  if (!Array.isArray(history) || history.length === 0) return '';
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i];
    if (msg?.role !== 'user') continue;
    return extractUserTextForDetection(msg.content);
  }
  return '';
}

const ALLOWED_CLIENT_ROLES = new Set(['user', 'assistant']);

function sanitizeMessageContent(content, role = 'user') {
  const allowImages = role === 'user';

  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const sanitizedParts = [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        sanitizedParts.push({ type: 'text', text: part.text });
        continue;
      }
      if (
        allowImages &&
        part.type === 'image_url' &&
        typeof part.image_url?.url === 'string' &&
        isSafeImageUrl(part.image_url.url)
      ) {
        sanitizedParts.push({
          type: 'image_url',
          image_url: { url: part.image_url.url },
        });
      }
    }
    return sanitizedParts;
  }
  if (content && typeof content === 'object') {
    if (content.type === 'text' && typeof content.text === 'string') {
      return content.text;
    }
    if (
      allowImages &&
      content.type === 'image_url' &&
      typeof content.image_url?.url === 'string' &&
      isSafeImageUrl(content.image_url.url)
    ) {
      return [{ type: 'image_url', image_url: { url: content.image_url.url } }];
    }
    if (typeof content.text === 'string') {
      return content.text;
    }
  }
  return '';
}

export function sanitizeConversationHistory(history = []) {
  if (!Array.isArray(history)) return [];
  const sanitized = [];
  for (const msg of history) {
    if (!msg || typeof msg !== 'object') continue;
    if (!ALLOWED_CLIENT_ROLES.has(msg.role)) continue;
    sanitized.push({
      role: msg.role,
      content: sanitizeMessageContent(msg.content, msg.role),
    });
  }
  return sanitized;
}

export async function prepareConversationRequest({
  history = [],
  channel = 'chat',
  basePrompt = '',
  visionToolsEnabled = false,
} = {}) {
  const rawHistory = Array.isArray(history) ? history : [];
  const sanitizedHistory = sanitizeConversationHistory(rawHistory);
  const visionFirst = hasImageInLatestUserTurn(sanitizedHistory);
  const inputSummary = summarizeUserInputModalities(sanitizedHistory);
  const userSignals = Array.from(
    new Set(
      rawHistory.flatMap((msg) => detectInjectionSignals(extractUserTextForDetection(msg?.content)))
    )
  );
  const latestUserText = extractLatestUserText(sanitizedHistory);

  return {
    visionFirst,
    imageUrls: extractLatestUserImageUrls(sanitizedHistory),
    latestUserText,
    history: sanitizedHistory,
    messages: [
      {
        role: 'system',
        content: buildSystemContent(basePrompt, {
          visionFirst,
          visionToolsEnabled: visionFirst && Boolean(visionToolsEnabled),
        }),
      },
      ...sanitizedHistory,
    ],
    telemetry: {
      channel,
      inputSummary,
      userSignals,
    },
  };
}
