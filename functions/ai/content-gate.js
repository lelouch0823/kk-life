/**
 * 流式内容门控器（ContentGate）
 *
 * 仅用于屏蔽模型泄露的思考链标签（<think>/<thought>/<reasoning>）或伪工具文本（<tools>/<arg_key>），
 * 绝不将纯文本升级为可执行工具调用。
 *
 * @module ai/content-gate
 */
import { AI_TOOLS } from '../api/utils/ai-prompts.js';

const EXTRA_KNOWN_TOOL_NAMES = ['getCustomerOrders', 'getPurchaseSuggestions'];

export const DEFAULT_TOOL_NAMES = Object.freeze(
  Array.from(
    new Set([
      ...AI_TOOLS.map((tool) => tool?.function?.name).filter(Boolean),
      ...EXTRA_KNOWN_TOOL_NAMES,
    ])
  )
);

export const DEFAULT_DANGER_TAGS = Object.freeze([
  'tools',
  'call',
  'arg_key',
  'arg_value',
  'function_name',
  'parameters',
  'tool_code',
  'thought',
  'think',
  'reasoning',
]);

function escapeRegExp(source) {
  return String(source || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasDangerTag(text, tags) {
  const normalized = String(text || '').toLowerCase();
  return tags.some((tag) => normalized.includes(`<${tag}`) || normalized.includes(`</${tag}`));
}

function detectStructuredToolPattern(text) {
  return (
    /"name"\s*:\s*"[^"]+"\s*,\s*"arguments"\s*:\s*[{[]/i.test(text) ||
    /<tools\b/i.test(text) ||
    /<arg_key>/i.test(text) ||
    /<arg_value>/i.test(text)
  );
}

function findWeakToolNameIndex(text, toolNames) {
  for (const name of toolNames) {
    const pattern = new RegExp(`\\b${escapeRegExp(name)}\\b`, 'i');
    const match = pattern.exec(text);
    if (match) return match.index;
  }
  return -1;
}

function findStrongBoundaryIndex(text, dangerTags) {
  const lower = String(text || '').toLowerCase();
  let minIndex = -1;

  const candidates = [
    lower.indexOf('<tools'),
    lower.search(/"name"\s*:\s*"[^"]+"\s*,\s*"arguments"\s*:\s*[{[]/i),
    lower.indexOf('<arg_key>'),
    lower.indexOf('<arg_value>'),
  ].filter((idx) => idx >= 0);

  for (const tag of dangerTags) {
    const openIdx = lower.indexOf(`<${tag}`);
    const closeIdx = lower.indexOf(`</${tag}`);
    if (openIdx >= 0) candidates.push(openIdx);
    if (closeIdx >= 0) candidates.push(closeIdx);
  }

  for (const idx of candidates) {
    if (idx < 0) continue;
    if (minIndex === -1 || idx < minIndex) minIndex = idx;
  }

  return minIndex;
}

export class ContentGate {
  constructor(options = {}) {
    this.state = 'pass';
    this.buffer = '';
    this.blockedContent = '';
    this.lookahead = Number.isFinite(options.lookahead) ? options.lookahead : 80;
    this.suspectWindow = Number.isFinite(options.suspectWindow) ? options.suspectWindow : 220;
    this.recoveryWindow = Number.isFinite(options.recoveryWindow) ? options.recoveryWindow : 300;
    this.toolNames =
      Array.isArray(options.toolNames) && options.toolNames.length > 0
        ? options.toolNames
        : DEFAULT_TOOL_NAMES;
    this.dangerTags =
      Array.isArray(options.dangerTags) && options.dangerTags.length > 0
        ? options.dangerTags
        : DEFAULT_DANGER_TAGS;
    this.stats = {
      inputChars: 0,
      outputChars: 0,
      blockedChars: 0,
      blockedEvents: 0,
      recoveredChars: 0,
      recoveredEvents: 0,
      suspectTransitions: 0,
    };
  }

  push(chunk) {
    const text = String(chunk || '');
    if (!text) return { safeText: '', blocked: this.state === 'blocking' };
    this.stats.inputChars += text.length;

    if (this.state === 'blocking') {
      this.blockedContent += text;
      this.stats.blockedChars += text.length;
      const recovered = this._tryRecover();
      if (recovered) {
        this.stats.outputChars += recovered.length;
      }
      return { safeText: recovered, blocked: true };
    }

    this.buffer += text;

    const strongIndex = this._findStrongIndex(this.buffer);
    if (strongIndex >= 0) {
      const safe = this.buffer.slice(0, strongIndex);
      const blocked = this.buffer.slice(strongIndex);
      this.buffer = '';
      this.state = 'blocking';
      this.blockedContent += blocked;
      this.stats.blockedEvents += 1;
      this.stats.blockedChars += blocked.length;
      this.stats.outputChars += safe.length;
      return { safeText: safe, blocked: true };
    }

    const weakHit = findWeakToolNameIndex(this.buffer, this.toolNames) >= 0;
    if (weakHit && this.state === 'pass') {
      this.state = 'suspect';
      this.stats.suspectTransitions += 1;
    }

    if (this.state === 'suspect' && this.buffer.length < this.suspectWindow) {
      return { safeText: '', blocked: false };
    }

    if (this.buffer.length > this.lookahead) {
      const safe = this.buffer.slice(0, -this.lookahead);
      this.buffer = this.buffer.slice(-this.lookahead);
      if (this.state === 'suspect') {
        this.state = 'pass';
      }
      this.stats.outputChars += safe.length;
      return { safeText: safe, blocked: false };
    }

    return { safeText: '', blocked: false };
  }

  flush() {
    if (this.state === 'blocking') {
      this.blockedContent += this.buffer;
      this.stats.blockedChars += this.buffer.length;
      this.buffer = '';
      return '';
    }

    const strongIndex = this._findStrongIndex(this.buffer);
    if (strongIndex >= 0) {
      const safe = this.buffer.slice(0, strongIndex);
      const blocked = this.buffer.slice(strongIndex);
      this.blockedContent += blocked;
      this.stats.blockedEvents += 1;
      this.stats.blockedChars += blocked.length;
      this.stats.outputChars += safe.length;
      this.buffer = '';
      return safe;
    }

    const remaining = this.buffer;
    this.buffer = '';
    this.state = 'pass';
    this.stats.outputChars += remaining.length;
    return remaining;
  }

  getStats() {
    return {
      ...this.stats,
      state: this.state,
      blockedContentChars: this.blockedContent.length,
    };
  }

  _findStrongIndex(text) {
    if (!text) return -1;
    if (!hasDangerTag(text, this.dangerTags) && !detectStructuredToolPattern(text)) return -1;
    return findStrongBoundaryIndex(text, this.dangerTags);
  }

  _tryRecover() {
    const tail = this.blockedContent.slice(-this.recoveryWindow);
    const splitMatch = /(?:\n{2,}|[。！？!?]\s+)/.exec(tail);
    if (!splitMatch) return '';

    const splitAbsolute =
      this.blockedContent.length - tail.length + splitMatch.index + splitMatch[0].length;
    const candidate = this.blockedContent.slice(splitAbsolute);
    if (!candidate) return '';

    if (
      this._findStrongIndex(candidate) >= 0 ||
      findWeakToolNameIndex(candidate, this.toolNames) >= 0
    ) {
      return '';
    }

    this.blockedContent = this.blockedContent.slice(0, splitAbsolute);
    this.state = 'pass';
    this.stats.recoveredEvents += 1;
    this.stats.recoveredChars += candidate.length;
    return candidate;
  }
}
