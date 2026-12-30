/**
 * tools/defect-triage/state-store.mjs
 *
 * 缺陷分诊与 HITL 工作流的本地原子状态存储（零外部依赖纯 Node ESM）。
 * - 所有写入采用「同目录临时文件 + fs.renameSync」原子替换，进程中断不会产生半写 JSON；
 * - 所有 ID 文件名经安全字符白名单过滤与 path.resolve 包含性校验，杜绝路径穿越；
 * - 去重表带 TTL 与最大条数上限，杜绝无界内存/磁盘增长；
 * - 读取损坏 JSON 时自愈视为默认值，不抛未捕获异常。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DEDUP_MAX_ENTRIES = 5000;

export function safeTicketId(rawId) {
  const cleaned = String(rawId ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  return cleaned || 'ticket';
}

export function stableStringify(value) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (value !== null && typeof value.toJSON === 'function') {
    return stableStringify(value.toJSON());
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item) ?? 'null').join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    const encoded = stableStringify(value[k]);
    // 与 JSON.stringify 一致：忽略值为 undefined/function/symbol 的对象属性，保证落盘读回后哈希不变
    if (encoded !== undefined) parts.push(`${JSON.stringify(k)}:${encoded}`);
  }
  return `{${parts.join(',')}}`;
}

export function hashObjectSha256(obj) {
  return crypto.createHash('sha256').update(stableStringify(obj) ?? 'null', 'utf8').digest('hex');
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export class StateStore {
  constructor(options = {}) {
    const rawDir = typeof options === 'string' ? options : options?.stateDir;
    if (!rawDir || typeof rawDir !== 'string') {
      throw new Error('StateStore requires stateDir');
    }
    this.stateDir = path.resolve(rawDir);
    this.dedupTtlMs = Number(options?.dedupTtlMs) > 0 ? Number(options.dedupTtlMs) : DEFAULT_DEDUP_TTL_MS;
    this.dedupMaxEntries =
      Number(options?.dedupMaxEntries) > 0
        ? Math.min(50000, Math.floor(Number(options.dedupMaxEntries)))
        : DEFAULT_DEDUP_MAX_ENTRIES;
    fs.mkdirSync(this.stateDir, { recursive: true });
    for (const sub of ['tickets', 'cards', 'approvals', 'reports']) {
      fs.mkdirSync(this._subDir(sub), { recursive: true });
    }
  }

  _subDir(name) {
    const dir = path.resolve(this.stateDir, name);
    if (dir !== this.stateDir && !dir.startsWith(this.stateDir + path.sep)) {
      throw new Error('Invalid state subdirectory');
    }
    return dir;
  }

  _fileIn(sub, filename) {
    const dir = this._subDir(sub);
    const target = path.resolve(dir, filename);
    if (!target.startsWith(dir + path.sep)) {
      throw new Error('Path traversal blocked in StateStore');
    }
    return target;
  }

  _ticketPath(ticketId) {
    return this._fileIn('tickets', `${safeTicketId(ticketId)}.json`);
  }

  _cardPath(ticketId) {
    return this._fileIn('cards', `${safeTicketId(ticketId)}.json`);
  }

  _approvalPath(ticketId) {
    return this._fileIn('approvals', `${safeTicketId(ticketId)}.json`);
  }

  saveTicket(ticket = {}) {
    const id = safeTicketId(ticket.ticketId || ticket.id);
    const now = Date.now();
    const existing = this.getTicket(id);
    const record = {
      ...existing,
      ...ticket,
      ticketId: id,
      createdAt: existing?.createdAt || ticket.createdAt || now,
      updatedAt: now,
    };
    writeJsonAtomic(this._ticketPath(id), record);
    return record;
  }

  getTicket(ticketId) {
    return readJsonSafe(this._ticketPath(ticketId), null);
  }

  updateTicketStatus(ticketId, status, extra = {}) {
    const existing = this.getTicket(ticketId) || { ticketId: safeTicketId(ticketId) };
    return this.saveTicket({
      ...existing,
      ...extra,
      ticketId: safeTicketId(ticketId),
      status,
    });
  }

  saveCard(card = {}) {
    if (!card.ticketId) throw new Error('Card requires ticketId');
    writeJsonAtomic(this._cardPath(card.ticketId), card);
    return card;
  }

  getCard(ticketId) {
    return readJsonSafe(this._cardPath(ticketId), null);
  }

  saveApproval(approval = {}) {
    if (!approval.ticketId) throw new Error('Approval requires ticketId');
    const record = { ...approval, savedAt: Date.now() };
    writeJsonAtomic(this._approvalPath(approval.ticketId), record);
    return record;
  }

  getApproval(ticketId) {
    return readJsonSafe(this._approvalPath(ticketId), null);
  }

  _featurePoolPath() {
    return this._fileIn('', 'feature-pool.json');
  }

  upsertFeaturePoolItem(item = {}) {
    const poolPath = this._featurePoolPath();
    const current = readJsonSafe(poolPath, []);
    const list = Array.isArray(current) ? current : [];
    const id = String(item.id || item.ticketId || hashObjectSha256(item).slice(0, 16));
    const now = Date.now();
    const normalized = { ...item, id, updatedAt: now };
    const idx = list.findIndex((entry) => String(entry?.id) === id);
    let deduplicated = false;
    if (idx >= 0) {
      normalized.createdAt = list[idx].createdAt || now;
      list[idx] = normalized;
      deduplicated = true;
    } else {
      normalized.createdAt = item.createdAt || now;
      list.push(normalized);
    }
    writeJsonAtomic(poolPath, list);
    return { item: normalized, deduplicated, total: list.length };
  }

  _dedupPath() {
    return this._fileIn('', 'dedup.json');
  }

  /**
   * 幂等键去重：首次（或超 TTL）返回 false 并记录；窗口内重复返回 true。
   */
  isDuplicate(key, nowMs = Date.now()) {
    const dedupPath = this._dedupPath();
    const raw = readJsonSafe(dedupPath, { entries: {} });
    const entries = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object'
      ? { ...raw.entries }
      : {};

    // 清理过期项
    for (const [k, ts] of Object.entries(entries)) {
      if (!Number.isFinite(Number(ts)) || nowMs - Number(ts) > this.dedupTtlMs) {
        delete entries[k];
      }
    }

    const strKey = String(key || '');
    if (!strKey) return false;
    if (Object.prototype.hasOwnProperty.call(entries, strKey)) {
      return true;
    }

    entries[strKey] = nowMs;
    // 容量上限 FIFO 淘汰最旧记录
    const keys = Object.keys(entries);
    if (keys.length > this.dedupMaxEntries) {
      keys
        .sort((a, b) => Number(entries[a]) - Number(entries[b]))
        .slice(0, keys.length - this.dedupMaxEntries)
        .forEach((k) => delete entries[k]);
    }

    writeJsonAtomic(dedupPath, { entries });
    return false;
  }

  saveReport(ticketId, kind = 'report', data = {}) {
    const stamp = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const safeKind = String(kind || 'report').replace(/[^A-Za-z0-9_-]/g, '-');
    const filename = `${safeTicketId(ticketId)}-${stamp}-${safeKind}.json`;
    const reportPath = this._fileIn('reports', filename);
    const payload = { ...data, reportSavedAt: Date.now() };
    writeJsonAtomic(reportPath, payload);
    return reportPath;
  }

  saveTextArtifact(ticketId, kind = 'artifact', ext = 'txt', content = '') {
    const stamp = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const safeKind = String(kind || 'artifact').replace(/[^A-Za-z0-9_-]/g, '-');
    const safeExt = String(ext || 'txt').replace(/[^a-zA-Z0-9]/g, '') || 'txt';
    const filename = `${safeTicketId(ticketId)}-${stamp}-${safeKind}.${safeExt}`;
    const filePath = this._fileIn('reports', filename);
    fs.writeFileSync(filePath, String(content ?? ''), 'utf8');
    return filePath;
  }
}
