import { detectInjectionSignals } from './conversation-service.js';

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .join(' ');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

function extractAllMessagesText(history = []) {
  if (!Array.isArray(history)) return '';
  return history.map((message) => extractMessageText(message?.content)).join(' ');
}

function collectImageParts(history = []) {
  if (!Array.isArray(history)) return [];
  const parts = [];
  for (const message of history) {
    const content = message?.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part?.type === 'image_url') parts.push(part);
      }
    } else if (content && typeof content === 'object' && content.type === 'image_url') {
      parts.push(content);
    }
  }
  return parts;
}

function countImages(history = []) {
  return collectImageParts(history).length;
}

function maxImageUrlLength(history = []) {
  return collectImageParts(history).reduce(
    (max, part) => Math.max(max, String(part?.image_url?.url || '').length),
    0
  );
}

export function validateAIRequest({ history = [], limits = {}, userSignals = [] } = {}) {
  const safeHistory = Array.isArray(history) ? history : [];
  const text = extractAllMessagesText(safeHistory);
  const imageCount = countImages(safeHistory);
  const longestImage = maxImageUrlLength(safeHistory);

  if (
    text.length > Number(limits.maxInputLength || 10000) ||
    imageCount > Number(limits.maxImageCount || 10) ||
    longestImage > Number(limits.maxImageUrlLength || 5000000)
  ) {
    return {
      decision: 'block',
      reason: 'input_too_large',
      disableTools: false,
    };
  }

  const checkInjection = limits.enablePromptInjectionCheck !== false;
  const detectedSignals = checkInjection
    ? safeHistory.flatMap((message) => detectInjectionSignals(extractMessageText(message?.content)))
    : [];
  const providedSignals = Array.isArray(userSignals) ? userSignals : [];
  const mergedSignals = Array.from(new Set([...providedSignals, ...detectedSignals]));

  if (checkInjection && mergedSignals.length >= 3) {
    return {
      decision: 'degrade',
      reason: 'prompt_injection_risk',
      disableTools: true,
    };
  }

  return {
    decision: 'allow',
    reason: null,
    disableTools: false,
  };
}
