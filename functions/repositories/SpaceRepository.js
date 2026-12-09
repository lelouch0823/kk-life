import { buildSetClause } from '../api/utils/sql.js';
import { chunkArray, executeBatchChunks } from '../lib/db/batch.js';
/**
 * 共享空间仓库 (Space Repository)
 * ===================================
 *
 * 负责共享空间 (Spaces) 及其关联文件 (Space Files) 的数据库操作。
 * 遵循 SOTA 模式，集成真实的统计查询逻辑。
 */
export class SpaceRepository {
    db;
    now;
    /** 允许通过 update() 修改的列名白名单 */
    static ALLOWED_UPDATE_COLUMNS = new Set([
        'name', 'description', 'is_public', 'password', 'share_token',
        'expires_at', 'template', 'template_data', 'share_mode',
        'product_id', 'variant_id', 'cover_file_id', 'sort_order',
        'parent_id', 'updated_at',
    ]);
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
    _nonExpiredSpaceWhereClause(alias = 's') {
        return `(${alias}.expires_at IS NULL OR ${alias}.expires_at >= ?)`;
    }
    _salespersonSafeSpaceColumnsSQL(alias = 's') {
        return `
          ${alias}.id,
          ${alias}.parent_id,
          ${alias}.name,
          ${alias}.description,
          ${alias}.template,
          ${alias}.template_data,
          ${alias}.cover_file_id,
          ${alias}.share_token,
          ${alias}.is_public,
          ${alias}.expires_at,
          ${alias}.view_count,
          ${alias}.download_count,
          ${alias}.sort_order,
          ${alias}.share_mode,
          ${alias}.product_id,
          ${alias}.variant_id,
          ${alias}.created_at,
          ${alias}.updated_at,
          CASE WHEN ${alias}.password IS NOT NULL AND ${alias}.password != '' THEN 1 ELSE 0 END as has_password
        `;
    }
    _stripSensitiveSpaceFields(row) {
        if (!row || typeof row !== 'object')
            return row;
        if (!('password' in row))
            return row;
        const { password, ...safeRow } = row;
        return {
            ...safeRow,
            has_password: safeRow.has_password !== undefined ? safeRow.has_password : (password ? 1 : 0),
        };
    }
    _productProjectionSQL() {
        return `
          p.id as p_bound_id,
          p.spu as p_sku,
          CASE
            WHEN s.product_id IS NULL THEN NULL
            WHEN p.id IS NULL THEN 'archived'
            WHEN COALESCE(pp.active_variant_count, 0) > 0 THEN 'active'
            ELSE 'archived'
          END as p_status,
          p.brand as p_brand,
          p.series as p_series,
          (
            SELECT json_group_object(pd.id, pd.name)
            FROM product_dimensions pd
            WHERE pd.product_id = p.id
          ) as p_dimension_map,
          COALESCE(pv.price, (SELECT MIN(price) FROM product_variants WHERE product_id = p.id), 0) as p_price,
          p.specifications as p_specs,
          p.images as p_images,
          pv.id as pv_bound_id,
          pv.sku as pv_sku,
          pv.status as pv_status,
          pv.price as pv_price,
          pv.options_values as pv_options_values
        `;
    }
    _variantImageProjectionSQL() {
        return `
          (
            SELECT vi.image_id
            FROM variant_images vi
            WHERE vi.variant_id = s.variant_id AND vi.is_primary = 1
            ORDER BY vi.sort_order ASC, vi.created_at ASC
            LIMIT 1
          ) as variant_primary_image_id,
          COALESCE(
            (
              SELECT vi.image_id
              FROM variant_images vi
              WHERE vi.variant_id = s.variant_id AND vi.is_primary = 1
              ORDER BY vi.sort_order ASC, vi.created_at ASC
              LIMIT 1
            ),
            pv.image_id,
            json_extract(p.images, '$[0]')
          ) as display_image_id
        `;
    }
    _spaceFileCountJoinSQL() {
        return `
        LEFT JOIN (
            -- R3（C-F5）：文件计数排除已软删文件——与公开端 /space/[token] 口径
            -- 一致，否则销售端列表计数虚高且与客户看到的列表不符
            SELECT sf.space_id, COUNT(*) as file_count
            FROM space_files sf
            JOIN files f ON f.id = sf.file_id
                 AND (f.is_deleted IS NULL OR f.is_deleted = 0)
            GROUP BY sf.space_id
        ) sf_count ON sf_count.space_id = s.id
      `;
    }
    _spaceProductJoinsSQL() {
        return `
        -- R3（C-F5）：封面文件已软删时不取（display_image_id 为 NULL，前端回退占位图）
        LEFT JOIN files f ON s.cover_file_id = f.id
          AND (f.is_deleted IS NULL OR f.is_deleted = 0)
        LEFT JOIN products p ON s.product_id = p.id
        LEFT JOIN product_projection pp ON pp.product_id = p.id
        LEFT JOIN product_variants pv ON s.variant_id = pv.id AND pv.product_id = s.product_id
      `;
    }
    /**
     * 获取空间列表 (含封面和文件数)
     * @returns 空间列表
     */
    async findAll() {
        const { results } = await this.db
            .prepare(`
        SELECT s.*,
          COALESCE(sf_count.file_count, 0) as file_count,
          f.storage_key as cover_storage_key,
          ${this._productProjectionSQL()},
          ${this._variantImageProjectionSQL()}
        FROM spaces s
        ${this._spaceFileCountJoinSQL()}
        ${this._spaceProductJoinsSQL()}
        WHERE s.parent_id IS NULL
        ORDER BY s.updated_at DESC
      `)
            .all();
        return results;
    }
    /**
     * 根据 Product ID 获取相关空间列表
     * @param productId 商品 ID
     * @returns 空间列表
     */
    async findByProductId(productId) {
        const now = Date.now();
        const { results } = await this.db
            .prepare(`
        SELECT s.*,
          COALESCE(sf_count.file_count, 0) as file_count,
          f.storage_key as cover_storage_key,
          ${this._productProjectionSQL()},
          ${this._variantImageProjectionSQL()}
        FROM spaces s
        ${this._spaceFileCountJoinSQL()}
        ${this._spaceProductJoinsSQL()}
        WHERE s.product_id = ?
          AND s.parent_id IS NULL
          AND ${this._nonExpiredSpaceWhereClause('s')}
        ORDER BY s.updated_at DESC
      `)
            .bind(productId, now)
            .all();
        return results;
    }
    /**
     * 根据 ID 获取空间详情
     * @param id 空间 ID
     * @returns 空间详情，不存在时返回 null
     */
    async findById(id) {
        return await this.db.prepare(`
            SELECT s.*,
              ${this._variantImageProjectionSQL()},
              ${this._productProjectionSQL()}
            FROM spaces s
            LEFT JOIN products p ON s.product_id = p.id
            LEFT JOIN product_projection pp ON pp.product_id = p.id
            LEFT JOIN product_variants pv ON s.variant_id = pv.id AND pv.product_id = s.product_id
            WHERE s.id = ?
        `).bind(id).first();
    }
    /**
     * 获取空间及其文件列表
     * @param id 空间 ID
     * @returns 空间及其文件，不存在时返回 null
     */
    async getWithFiles(id) {
        const space = await this.findById(id);
        if (!space)
            return null;
        const { results: files } = await this.db
            .prepare(`
        SELECT f.* FROM files f
        JOIN space_files sf ON f.id = sf.file_id
        WHERE sf.space_id = ?
          AND (f.is_deleted IS NULL OR f.is_deleted = 0)
        ORDER BY sf.sort_order ASC, f.created_at DESC
      `)
            .bind(id)
            .all();
        return { space, files };
    }
    /**
     * 获取空间统计信息 (View count, stats, and trend)
     * @param id 空间 ID
     * @param days 趋势天数
     * @param startTimestamp 统计起始时间戳 (UTC)
     * @returns 统计信息
     */
    async getStats(id, days, startTimestamp) {
        const space = await this.db
            .prepare('SELECT view_count, download_count FROM spaces WHERE id = ?')
            .bind(id)
            .first();
        if (!space)
            return null;
        const fileStats = await this.db
            .prepare(`SELECT
        COUNT(*) as file_count,
        COALESCE(SUM(f.size), 0) as total_size
      FROM files f
      JOIN space_files sf ON f.id = sf.file_id
      WHERE sf.space_id = ?
        AND (f.is_deleted IS NULL OR f.is_deleted = 0)`)
            .bind(id)
            .first();
        // 从 space_access_logs 表聚合真实访问数据 (使用 SOTA +8 hours 修正)
        const { results: trendData } = await this.db
            .prepare(`SELECT DATE(accessed_at / 1000, 'unixepoch', '+8 hours') as date, COUNT(*) as count
       FROM space_access_logs
       WHERE space_id = ? AND accessed_at >= ?
       GROUP BY date
       ORDER BY date ASC`)
            .bind(id, startTimestamp)
            .all();
        return {
            viewCount: space.view_count || 0,
            downloadCount: space.download_count || 0,
            fileCount: fileStats?.file_count || 0,
            totalSize: fileStats?.total_size || 0,
            trendData,
        };
    }
    /**
     * 创建空间
     * @param data 空间数据
     * @returns 创建结果
     */
    async create(data) {
        await this.db
            .prepare(`
        INSERT INTO spaces (id, name, description, is_public, password, share_token, expires_at, template, template_data, share_mode, product_id, variant_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
            .bind(data.id, data.name, data.description, data.isPublic ? 1 : 0, data.password, data.shareToken, data.expiresAt, data.template, data.templateData, data.shareMode || 'none', data.productId || null, data.variantId || null, data.createdAt, data.updatedAt)
            .run();
        return { id: data.id };
    }
    /**
     * 更新空间
     * @param id 空间 ID
     * @param updates 列名 -> 值的映射
     * @returns 是否实际更新
     */
    async update(id, updates) {
        if (!updates || Object.keys(updates).length === 0)
            return false;
        // H05: 过滤非法列名，仅允许白名单中的列
        const filtered = {};
        for (const [key, value] of Object.entries(updates)) {
            if (SpaceRepository.ALLOWED_UPDATE_COLUMNS.has(key)) {
                filtered[key] = value;
            }
        }
        if (Object.keys(filtered).length === 0)
            return false;
        const updateData = { ...filtered };
        updateData.updated_at = this.now();
        const { clause, values } = buildSetClause(updateData);
        const result = await this.db
            .prepare(`UPDATE spaces SET ${clause} WHERE id = ?`)
            .bind(...values, id)
            .run();
        return (result?.meta?.changes || 0) > 0;
    }
    /**
     * 删除空间 (Transaction)
     * @param id 空间 ID
     * @returns 是否实际删除
     */
    async delete(id) {
        await this.db.batch([
            this.db.prepare('DELETE FROM space_files WHERE space_id = ?').bind(id),
            this.db.prepare('DELETE FROM spaces WHERE id = ?').bind(id),
        ]);
        return true;
    }
    /**
     * 添加文件到空间
     * @param spaceId 空间 ID
     * @param fileIds 文件 ID 列表
     */
    async addFiles(spaceId, fileIds) {
        // INSERT OR IGNORE：space_files 有 UNIQUE(space_id, file_id)，
        // 重复添加（含 folderIds 展开后与已选文件的交集）幂等跳过而非报错
        const statements = fileIds.map((fileId, index) => this.db
            .prepare('INSERT OR IGNORE INTO space_files (space_id, file_id, sort_order, added_at) VALUES (?, ?, ?, ?)')
            .bind(spaceId, fileId, index, Date.now()));
        await executeBatchChunks(this.db, statements);
        // Update space updated_at
        await this.db
            .prepare('UPDATE spaces SET updated_at = ? WHERE id = ?')
            .bind(Date.now(), spaceId)
            .run();
    }
    /**
     * 从空间移除文件
     * @param spaceId 空间 ID
     * @param fileIds 文件 ID 列表
     */
    async removeFiles(spaceId, fileIds) {
        for (const fileIdChunk of chunkArray(fileIds, 98)) {
            const placeholders = fileIdChunk.map(() => '?').join(',');
            await this.db
                .prepare(`DELETE FROM space_files WHERE space_id = ? AND file_id IN (${placeholders})`)
                .bind(spaceId, ...fileIdChunk)
                .run();
        }
    }
    /**
     * 更新文件排序
     * @param spaceId 空间 ID
     * @param fileIds 排序后的文件 ID 列表
     */
    async reorderFiles(spaceId, fileIds) {
        // Use a transaction batch for performance
        const statements = fileIds.map((fileId, index) => this.db
            .prepare('UPDATE space_files SET sort_order = ? WHERE space_id = ? AND file_id = ?')
            .bind(index, spaceId, fileId));
        // Update space updated_at
        statements.push(this.db
            .prepare('UPDATE spaces SET updated_at = ? WHERE id = ?')
            .bind(Date.now(), spaceId));
        await executeBatchChunks(this.db, statements);
    }
    /**
     * 获取子空间列表
     * @param parentId 父空间 ID
     * @returns 子空间列表
     */
    async findSubspaces(parentId) {
        const { results } = await this.db
            .prepare(`
        SELECT s.*,
            COALESCE(sf_count.file_count, 0) as file_count,
            f.storage_key as cover_storage_key,
            ${this._productProjectionSQL()},
            ${this._variantImageProjectionSQL()}
        FROM spaces s
        ${this._spaceFileCountJoinSQL()}
        ${this._spaceProductJoinsSQL()}
        WHERE s.parent_id = ?
        ORDER BY s.sort_order ASC, s.updated_at DESC
      `)
            .bind(parentId)
            .all();
        return results;
    }
    /**
     * 获取销售员可见的子空间列表
     * @param parentId 父空间 ID
     * @param salespersonId 销售员 ID
     * @returns 子空间列表
     */
    async findSubspacesForSalesperson(parentId, salespersonId) {
        const now = Date.now();
        const { results } = await this.db
            .prepare(`
        SELECT ${this._salespersonSafeSpaceColumnsSQL('s')},
            COALESCE(sf_count.file_count, 0) as file_count,
            f.storage_key as cover_storage_key,
            ${this._productProjectionSQL()},
            ${this._variantImageProjectionSQL()}
        FROM spaces s
        ${this._spaceFileCountJoinSQL()}
        ${this._spaceProductJoinsSQL()}
        WHERE s.parent_id = ?
          AND ${this._nonExpiredSpaceWhereClause('s')}
          AND (
            s.share_mode = 'all'
            OR (s.share_mode = 'selected' AND EXISTS (
                SELECT 1 FROM space_salesperson_shares sss
                WHERE sss.space_id = s.id AND sss.salesperson_id = ?
            ))
          )
        ORDER BY s.sort_order ASC, s.updated_at DESC
      `)
            .bind(parentId, now, salespersonId)
            .all();
        return (results || []).map((row) => this._stripSensitiveSpaceFields(row));
    }
    /**
     * 创建子空间
     * @param data 子空间数据
     * @returns 创建结果
     */
    async createSubspace(data) {
        await this.db
            .prepare(`
        INSERT INTO spaces (id, parent_id, name, description, is_public, password, share_token, expires_at, template, template_data, share_mode, product_id, variant_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
            .bind(data.id, data.parentId, data.name, data.description, data.isPublic ? 1 : 0, data.password, data.shareToken, data.expiresAt, data.template, data.templateData, data.shareMode || 'none', data.productId || null, data.variantId || null, data.createdAt, data.updatedAt)
            .run();
        return { id: data.id };
    }
    /**
     * 获取空间分享的销售员列表
     * @param id 空间 ID
     * @returns 销售员列表
     */
    async getSharedSalespersons(id) {
        const { results } = await this.db
            .prepare(`
        SELECT sp.id, sp.name, sp.store
        FROM space_salesperson_shares sss
        JOIN salespersons sp ON sss.salesperson_id = sp.id
        WHERE sss.space_id = ?
      `)
            .bind(id)
            .all();
        return results || [];
    }
    /**
     * 更新空间分享的销售员列表
     * @param id 空间 ID
     * @param salespersonIds 销售员 ID 列表
     */
    async updateSharedSalespersons(id, salespersonIds) {
        const nowMs = Date.now();
        const batch = [this.db.prepare('DELETE FROM space_salesperson_shares WHERE space_id = ?').bind(id)];
        if (salespersonIds.length > 0) {
            const insertStmt = this.db.prepare('INSERT INTO space_salesperson_shares (space_id, salesperson_id, shared_at) VALUES (?, ?, ?)');
            salespersonIds.forEach((spId) => {
                batch.push(insertStmt.bind(id, spId, nowMs));
            });
        }
        await executeBatchChunks(this.db, batch);
    }
    /**
     * 获取销售员可见的共享空间列表
     * @param salespersonId 销售员 ID
     * @returns 空间列表
     */
    async findAllForSalesperson(salespersonId) {
        const now = Date.now();
        const { results } = await this.db.prepare(`
            SELECT ${this._salespersonSafeSpaceColumnsSQL('s')},
                COALESCE(sf_count.file_count, 0) as file_count,
                f.storage_key as cover_storage_key,
                ${this._productProjectionSQL()},
                ${this._variantImageProjectionSQL()}
            FROM spaces s
            ${this._spaceFileCountJoinSQL()}
            ${this._spaceProductJoinsSQL()}
            WHERE s.parent_id IS NULL
              AND ${this._nonExpiredSpaceWhereClause('s')}
              AND (
               s.share_mode = 'all'
               OR (s.share_mode = 'selected' AND EXISTS (
                   SELECT 1 FROM space_salesperson_shares sss
                   WHERE sss.space_id = s.id AND sss.salesperson_id = ?
               ))
              )
            ORDER BY s.updated_at DESC
        `).bind(now, salespersonId).all();
        return (results || []).map((row) => this._stripSensitiveSpaceFields(row));
    }
    /**
     * 获取销售员可见的空间详情
     * @param spaceId 空间 ID
     * @param salespersonId 销售员 ID
     * @returns 空间详情（含文件），不存在或无权限时返回 null
     */
    async findByIdForSalesperson(spaceId, salespersonId) {
        const now = Date.now();
        const space = await this.db.prepare(`
            SELECT ${this._salespersonSafeSpaceColumnsSQL('s')},
                f.storage_key as cover_storage_key,
                ${this._productProjectionSQL()},
                ${this._variantImageProjectionSQL()}
            FROM spaces s
            ${this._spaceProductJoinsSQL()}
            WHERE s.id = ?
              AND ${this._nonExpiredSpaceWhereClause('s')}
              AND (s.share_mode = 'all'
                   OR (s.share_mode = 'selected' AND EXISTS (
                       SELECT 1 FROM space_salesperson_shares sss
                       WHERE sss.space_id = s.id AND sss.salesperson_id = ?
                   )))
        `).bind(spaceId, now, salespersonId).first();
        if (!space)
            return null;
        // R3（C-F5）：销售端空间详情排除已软删文件——软删后公开分享链接已
        // 不再返回该文件，销售端看到已删文件（且 /file/:id 会 404）属契约断裂
        const { results: files } = await this.db.prepare(`
            SELECT f.*, sf.section FROM files f
            JOIN space_files sf ON f.id = sf.file_id
            WHERE sf.space_id = ? AND (f.is_deleted IS NULL OR f.is_deleted = 0)
            ORDER BY sf.section, sf.sort_order ASC, f.created_at DESC
        `).bind(spaceId).all();
        return { ...this._stripSensitiveSpaceFields(space), files };
    }
}
