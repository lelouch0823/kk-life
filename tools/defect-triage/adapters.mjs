/**
 * tools/defect-triage/adapters.mjs
 *
 * 将 GitHub Issues / 飞书 / 企业微信 / 通用 JSON Webhook 载荷归一化为统一工单与标签事件。
 * 纯 Node 内置模块，零外部依赖。
 */

import crypto from 'node:crypto';
import { buildGithubTicketId } from './ticket-id.mjs';

function normalizeLabels(input) {
  let list = [];
  if (Array.isArray(input)) {
    list = input.map((item) =>
      item && typeof item === 'object' ? String(item.name || '') : String(item ?? '')
    );
  } else if (typeof input === 'string') {
    list = input.split(',');
  } else if (input && typeof input === 'object' && input.name) {
    list = [String(input.name)];
  }
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const label = String(raw || '').trim();
    if (label && !seen.has(label)) {
      seen.add(label);
      out.push(label);
    }
  }
  return out;
}

function shortHash(value) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(value ?? {}))
    .digest('hex')
    .slice(0, 16);
}

function safeSegment(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '-');
}

function extractFeishuText(payload) {
  const rawContent = payload.event?.message?.content;
  let text = '';
  if (typeof rawContent === 'string' && rawContent) {
    try {
      const parsed = JSON.parse(rawContent);
      text =
        parsed && typeof parsed === 'object' && parsed.text != null
          ? String(parsed.text)
          : rawContent;
    } catch {
      text = rawContent;
    }
  } else if (payload.text != null) {
    text = String(payload.text);
  } else if (payload.content != null && typeof payload.content !== 'object') {
    text = String(payload.content);
  }
  return text.trim();
}

export function adaptWebhookPayload({
  headers = {},
  payload = {},
  deliveryId = null,
  nowMs = Date.now(),
} = {}) {
  void headers;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { kind: 'ignored', reasonCode: 'UNSUPPORTED_PAYLOAD' };
  }

  // 1. GitHub Issues
  if (payload.issue && typeof payload.issue === 'object' && payload.action) {
    const issue = payload.issue;
    const repoFullName = String(payload.repository?.full_name || '');
    const ticketId = buildGithubTicketId(repoFullName, String(issue.number || ''));
    const labels = normalizeLabels(issue.labels);
    const ticket = {
      ticketId,
      number: issue.number || null,
      title: String(issue.title || ''),
      body: String(issue.body || ''),
      labels,
      source: 'github',
      author: String(payload.sender?.login || issue.user?.login || ''),
      url: String(issue.html_url || ''),
      repoFullName,
      createdAt: nowMs,
    };
    if (payload.action === 'opened' || payload.action === 'reopened') {
      return { kind: 'ticket', source: 'github', ticket, eventAction: payload.action };
    }
    if (payload.action === 'labeled') {
      const label = String(payload.label?.name || '');
      // GitHub labeled 事件通常无顶层时间戳，兜底用服务端接收时刻 nowMs；若事件显式携带则优先采用
      const rawEventTime =
        payload.labeled_at || payload.label?.labeled_at || payload.event?.created_at || null;
      const parsedEventTime = rawEventTime ? Date.parse(String(rawEventTime)) : NaN;
      const eventLabelTime =
        Number.isFinite(parsedEventTime) && parsedEventTime > 0 ? parsedEventTime : nowMs;
      return {
        kind: 'label_event',
        label,
        isApprovalLabel: label === 'hitl:approved-fix',
        actor: String(payload.sender?.login || ''),
        actorType: payload.sender?.type ? String(payload.sender.type) : null,
        labels: ticket.labels,
        ticket,
        labelAppliedAt: eventLabelTime,
      };
    }
    return { kind: 'ignored', reasonCode: 'IGNORED_GITHUB_ACTION' };
  }

  // 2. 飞书
  if (
    payload.type === 'url_verification' ||
    payload.header?.event_type ||
    payload.schema === '2.0' ||
    payload.token
  ) {
    if (payload.type === 'url_verification') {
      return { kind: 'challenge', challenge: String(payload.challenge || '') };
    }
    const text = extractFeishuText(payload);
    const id = payload.event?.message?.message_id || payload.header?.event_id || shortHash(payload);
    if (!text) {
      return { kind: 'ignored', reasonCode: 'FEISHU_EMPTY_MESSAGE' };
    }
    return {
      kind: 'ticket',
      source: 'feishu',
      ticket: {
        ticketId: `fs-${safeSegment(id)}`,
        number: null,
        title: text.slice(0, 60) || '飞书工单',
        body: text,
        labels: [],
        source: 'feishu',
        author: String(payload.event?.sender?.sender_id?.open_id || ''),
        createdAt: nowMs,
      },
    };
  }

  // 3. 企业微信
  if (payload.msgtype || payload.from?.userid || payload.weixin) {
    const rawText = payload.text?.content || payload.content || payload.message || '';
    const text = typeof rawText === 'string' ? rawText : String(rawText);
    const explicitId = payload.msgid || payload.msg_id || payload.webhook_msg_id || null;
    if (!text.trim() && !explicitId) {
      return { kind: 'ignored', reasonCode: 'WECOM_EMPTY_MESSAGE' };
    }
    const id = explicitId || shortHash(payload);
    return {
      kind: 'ticket',
      source: 'wecom',
      ticket: {
        ticketId: `wecom-${safeSegment(id)}`,
        title: text.slice(0, 60) || '企微工单',
        body: text,
        labels: normalizeLabels(payload.labels),
        source: 'wecom',
        author: String(payload.from?.userid || ''),
        number: null,
        createdAt: nowMs,
      },
    };
  }

  // 4. 通用 JSON
  const id = payload.ticketId || payload.id || deliveryId;
  const rawText = payload.text || payload.body || payload.description || payload.message || '';
  const text = typeof rawText === 'string' ? rawText : String(rawText);
  if (!id && !payload.title && !text) {
    return { kind: 'ignored', reasonCode: 'UNSUPPORTED_PAYLOAD' };
  }
  if (!id || !String(id).trim()) {
    return { kind: 'invalid', reasonCode: 'MISSING_TICKET_ID' };
  }
  const ticketId = String(id).trim();
  const source = String(payload.source || 'generic');
  return {
    kind: 'ticket',
    source,
    ticket: {
      ticketId,
      title: String(payload.title || text.slice(0, 60) || ticketId),
      body: String(text),
      labels: normalizeLabels(payload.labels),
      source,
      author: String(payload.author || payload.user || ''),
      number: payload.number || null,
      createdAt: nowMs,
    },
  };
}
