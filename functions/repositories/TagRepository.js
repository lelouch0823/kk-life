/**
 * 标签仓库 (Tag Repository)
 * ===================================
 */
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import { NotFoundError } from '../lib/hono/errors.js';

export class TagRepository {
  db;
  now;
  /**
   * 构造函数
   * @param db Cloudflare D1 数据库实例
   * @param deps 依赖注入
   * @param deps.now 时间戳函数，默认 Date.now
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || (() => Date.now());
  }

  /**
   * 获取所有标签
   * @returns 标签列表
   */
  async findAll() {
    const { results } = await this.db
      .prepare('SELECT id, name, color, created_at FROM tags ORDER BY name ASC')
      .all();
    return results;
  }

  /**
   * 创建标签
   * @param data 标签数据
   * @returns 创建结果
   * @throws 如果标签名已存在（UNIQUE 约束）
   */
  async create(data) {
    await this.db
      .prepare('INSERT INTO tags (id, name, color, created_at) VALUES (?, ?, ?, ?)')
      .bind(data.id, data.name, data.color || null, data.createdAt || this.now())
      .run();
    return { id: data.id };
  }

  /**
   * 分配标签到活跃文件（CAT-14: 校验活跃文件与标签存在性，且 INSERT OR IGNORE 幂等防重复报错）
   * @param {{ fileId: string, tagId: string, createdAt: number }} data
   */
  async assignToFile(data) {
    const [activeFile, existingTag] = await Promise.all([
      this.db
        .prepare('SELECT id FROM files WHERE id = ? AND COALESCE(is_deleted, 0) = 0')
        .bind(data.fileId)
        .first(),
      this.db.prepare('SELECT id FROM tags WHERE id = ?').bind(data.tagId).first(),
    ]);

    if (!activeFile) {
      throw new NotFoundError('文件不存在或已移入回收站');
    }
    if (!existingTag) {
      throw new NotFoundError('标签不存在');
    }

    await this.db
      .prepare('INSERT OR IGNORE INTO file_tags (file_id, tag_id, created_at) VALUES (?, ?, ?)')
      .bind(data.fileId, data.tagId, data.createdAt || this.now())
      .run();
  }

  /**
   * 从文件移除标签
   * @param fileId 文件 ID
   * @param tagId 标签 ID
   * @returns 是否实际删除
   */
  async removeFromFile(fileId, tagId) {
    const result = await this.db
      .prepare('DELETE FROM file_tags WHERE file_id = ? AND tag_id = ?')
      .bind(fileId, tagId)
      .run();
    return (result?.meta?.changes || 0) > 0;
  }

  /**
   * 标签名称搜索建议（轻量级，强制钳制 limit ∈ [1, 50] 防 SQLite LIMIT 负数全表扫描）
   * @param query 搜索关键词
   * @param limit 最大返回条数
   * @returns 标签建议列表
   */
  async suggest(query, limit = 10) {
    if (!query || !query.trim()) return [];
    const parsedLimit = Number(limit);
    const safeLimit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(50, Math.floor(parsedLimit))
        : 10;
    const term = buildContainsPattern(query.trim());
    const { results } = await this.db
      .prepare(
        `SELECT id, name, color FROM tags WHERE name LIKE ? ${LIKE_ESCAPE_CLAUSE} ORDER BY name ASC LIMIT ?`
      )
      .bind(term, safeLimit)
      .all();
    return results;
  }
}
