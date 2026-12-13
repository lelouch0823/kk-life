import { generateId, generateShareToken, hashPassword, verifyPassword, passwordHashNeedsMigration, now } from '../api/utils/id.js';
import { MS_PER_DAY } from '../api/utils/constants.js';
import { parseRepoPagination } from '../api/utils/pagination.js';
import { hasChanges } from '../api/utils/result.js';
import { buildSetClause, inClause } from '../api/utils/sql.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import { chunkArray } from '../lib/db/batch.js';
import { NotFoundError } from '../lib/hono/errors.js';
import { SalesSessionRepository } from './SalesSessionRepository.js';

/** 允许动态更新的列名白名单 */
const ALLOWED_UPDATE_COLUMNS = new Set([
  'name',
  'store',
  'phone',
  'password_hash',
  'is_active',
]);

/** 安全列投影（排除 password_hash、plain_password、access_token 等敏感列） */
const SALESPERSON_SAFE_COLUMNS = `
  id, name, store, phone, is_active, wechat_openid,
  last_login_at, last_login_ip, last_login_device,
  COALESCE(token_version, 1) AS token_version,
  created_at, updated_at
`;
const SALESPERSON_LIST_COLUMNS = `
  s.id, s.name, s.store, s.phone, s.is_active, s.wechat_openid,
  s.last_login_at, s.last_login_ip, s.last_login_device,
  COALESCE(s.token_version, 1) AS token_version,
  s.created_at, s.updated_at
`;
/** 鉴权专用列投影（仅用于登录口令校验） */
const SALESPERSON_AUTH_COLUMNS = `
  id, name, store, phone, password_hash, is_active,
  COALESCE(token_version, 1) AS token_version
`;

/**
 * 销售人员仓库
 * 处理销售人员的 CRUD、鉴权和密码管理
 */
export class SalespersonRepository {
    db;
    jwtSecret;
    passwordPepper;
    legacyPasswordPepper;
    /**
     * 构造函数
     * @param db Cloudflare D1 数据库实例
     * @param deps 依赖注入（字符串时作为口令 pepper 向后兼容）
     * @param deps.passwordPepper 主口令 pepper（PASSWORD_PEPPER || JWT_SECRET）
     * @param deps.legacyPasswordPepper 历史回退 pepper（JWT_SECRET），仅用于校验平滑迁移
     * @param deps.jwtSecret 向后兼容字段
     */
    constructor(db, deps = {}) {
        this.db = db;
        // 向后兼容：支持直接传入字符串
        if (typeof deps === 'string') {
            this.passwordPepper = deps;
            this.legacyPasswordPepper = '';
            this.jwtSecret = deps;
        }
        else {
            const primary = deps.passwordPepper || deps.jwtSecret || '';
            const legacy = deps.legacyPasswordPepper || deps.jwtSecret || '';
            this.passwordPepper = primary;
            this.legacyPasswordPepper = legacy && legacy !== primary ? legacy : '';
            this.jwtSecret = primary;
        }
    }
    /**
     * 根据 ID 查找销售人员（安全列投影，不返回口令哈希与内部 access_token）
     * @param id 销售人员 ID
     * @returns 销售人员对象，不存在时返回 null
     */
    async findById(id) {
        return await this.db
            .prepare(`
            SELECT ${SALESPERSON_SAFE_COLUMNS}
            FROM salespersons WHERE id = ?
        `)
            .bind(id)
            .first();
    }
    /**
     * 按登录标识查找启用中的销售人员（鉴权专用，含 password_hash）：
     * 1. 优先精确匹配 phone（唯一性最强）
     * 2. 未命中时精确匹配 name；若存在多个重名激活账号则拒绝模糊命中，防止误登录他人账号
     * @param identifier 手机号或姓名
     * @returns {Promise<{ salesperson: Object|null, ambiguous: boolean }>}
     */
    async findByLoginIdentifier(identifier) {
        const normalized = String(identifier || '').trim();
        if (!normalized) {
            return { salesperson: null, ambiguous: false };
        }
        const byPhone = await this.db
            .prepare(`
            SELECT ${SALESPERSON_AUTH_COLUMNS}
            FROM salespersons
            WHERE phone = ? AND is_active = 1
            LIMIT 2
        `)
            .bind(normalized)
            .all();
        const phoneRows = byPhone.results || [];
        if (phoneRows.length === 1) {
            return { salesperson: phoneRows[0], ambiguous: false };
        }
        if (phoneRows.length > 1) {
            return { salesperson: null, ambiguous: true };
        }
        const byName = await this.db
            .prepare(`
            SELECT ${SALESPERSON_AUTH_COLUMNS}
            FROM salespersons
            WHERE name = ? AND is_active = 1
            LIMIT 2
        `)
            .bind(normalized)
            .all();
        const nameRows = byName.results || [];
        if (nameRows.length === 1) {
            return { salesperson: nameRows[0], ambiguous: false };
        }
        if (nameRows.length > 1) {
            return { salesperson: null, ambiguous: true };
        }
        return { salesperson: null, ambiguous: false };
    }
    /**
     * 递增 token_version 以毫秒级失效已签发的所有销售端会话
     * @param id 销售人员 ID
     * @returns {Promise<number|null>}
     */
    async bumpTokenVersion(id) {
        const timestamp = now();
        const result = await this.db
            .prepare(`
            UPDATE salespersons
            SET token_version = COALESCE(token_version, 1) + 1,
                updated_at = ?
            WHERE id = ?
        `)
            .bind(timestamp, id)
            .run();
        if (!hasChanges(result)) {
            return null;
        }
        const row = await this.db
            .prepare('SELECT COALESCE(token_version, 1) AS token_version FROM salespersons WHERE id = ?')
            .bind(id)
            .first();
        return row ? Number(row.token_version) : null;
    }
    /**
     * 根据 AccessToken 查找销售人员（安全列投影）
     * @param token 访问令牌
     * @returns 销售人员对象，不存在时返回 null
     */
    async findByToken(token) {
        return await this.db
            .prepare(`
            SELECT ${SALESPERSON_SAFE_COLUMNS}
            FROM salespersons WHERE access_token = ?
        `)
            .bind(token)
            .first();
    }
    /**
     * 根据微信 OpenID 查找销售人员（安全列投影，含 token_version 供签发会话）
     * @param openid 微信 OpenID
     * @returns 销售人员对象，不存在时返回 null
     */
    async findByWechatOpenid(openid) {
        return await this.db
            .prepare(`
            SELECT ${SALESPERSON_SAFE_COLUMNS}
            FROM salespersons WHERE wechat_openid = ?
        `)
            .bind(openid)
            .first();
    }
    /**
     * 绑定微信 OpenID 到销售人员
     * @param id 销售人员 ID
     * @param openid 微信 OpenID
     * @returns 是否成功
     */
    async updateWechatOpenid(id, openid) {
        const result = await this.db
            .prepare('UPDATE salespersons SET wechat_openid = ?, updated_at = ? WHERE id = ?')
            .bind(openid, now(), id)
            .run();
        if (hasChanges(result))
            return true;
        const existing = await this.db.prepare('SELECT id FROM salespersons WHERE id = ?').bind(id).first();
        return Boolean(existing);
    }
    /**
     * 获取销售人员列表 (分页)
     * @param params 分页与搜索参数
     * @returns 分页结果
     */
    async list({ page = 1, limit = 50, search = '', storeIds = null }) {
        const { limit: safeLimit, offset } = parseRepoPagination({ page, limit }, { defaultPage: 1, defaultLimit: 50, maxLimit: 100 });
        if (Array.isArray(storeIds) && storeIds.length === 0) {
            return { results: [], total: 0, pages: 0 };
        }
        let whereClause = '1=1';
        const bindings = [];
        if (Array.isArray(storeIds)) {
            const uniqueStoreIds = [...new Set(storeIds.map((id) => String(id || '').trim()).filter(Boolean))];
            if (uniqueStoreIds.length === 0) {
                return { results: [], total: 0, pages: 0 };
            }
            const storeIdsJson = JSON.stringify(uniqueStoreIds);
            whereClause += ` AND (s.store_id IN (SELECT value FROM json_each(?)) OR EXISTS (
                SELECT 1 FROM user_role_assignments ura
                WHERE ura.user_id = s.user_id AND ura.scope_type = 'store' AND ura.scope_id IN (SELECT value FROM json_each(?))
            ))`;
            bindings.push(storeIdsJson, storeIdsJson);
        }
        if (search) {
            whereClause += ` AND (s.name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR s.store LIKE ? ${LIKE_ESCAPE_CLAUSE} OR s.phone LIKE ? ${LIKE_ESCAPE_CLAUSE})`;
            const term = buildContainsPattern(search);
            bindings.push(term, term, term);
        }
        const [countResult, listResult] = await Promise.all([
            this.db
                .prepare(`
                SELECT COUNT(*) as total FROM salespersons s WHERE ${whereClause}
            `)
                .bind(...bindings)
                .first(),
            this.db
                .prepare(`
                SELECT
                    ${SALESPERSON_LIST_COLUMNS}
                FROM salespersons s
                WHERE ${whereClause}
                ORDER BY s.created_at DESC, s.id DESC
                LIMIT ? OFFSET ?
            `)
                .bind(...bindings, safeLimit, offset)
                .all(),
        ]);
        const rows = listResult?.results || [];
        const pageIds = [...new Set(rows.map((row) => row?.id).filter(Boolean))];
        const orderCountBySalesperson = new Map();
        for (const idChunk of chunkArray(pageIds, 90)) {
            const { results: countRows = [] } = await this.db
                .prepare(`
                SELECT salesperson_id, COUNT(*) AS order_count
                FROM orders
                WHERE archived_at IS NULL AND salesperson_id IN ${inClause(idChunk)}
                GROUP BY salesperson_id
            `)
                .bind(...idChunk)
                .all();
            for (const row of countRows) {
                if (row?.salesperson_id) {
                    orderCountBySalesperson.set(row.salesperson_id, Number(row.order_count || 0));
                }
            }
        }
        const enrichedRows = rows.map((row) => ({
            ...row,
            order_count: orderCountBySalesperson.has(row.id)
                ? orderCountBySalesperson.get(row.id)
                : Number(row.order_count || 0),
        }));
        return {
            results: enrichedRows,
            total: countResult?.total ?? 0,
            pages: Math.ceil((countResult?.total ?? 0) / safeLimit),
        };
    }
    /**
     * 创建销售人员
     * @param data 销售人员数据
     * @returns 创建的销售人员信息
     */
    async create({ name, store, phone, password }) {
        const passwordHash = await hashPassword(password, this.passwordPepper);
        const timestamp = now();
        let id = '';
        let accessToken = '';
        let retries = 3;
        while (retries > 0) {
            id = generateId();
            accessToken = generateShareToken(12);
            try {
                await this.db
                    .prepare(`
                    INSERT INTO salespersons (id, name, store, phone, access_token, password_hash, is_active, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
                `)
                    .bind(id, name.trim(), store || null, phone || null, accessToken, passwordHash, timestamp, timestamp)
                    .run();
                break;
            }
            catch (e) {
                if (e.message.includes('UNIQUE constraint failed') && retries > 1) {
                    retries--;
                    continue;
                }
                throw e;
            }
        }
        return {
            id,
            name: name.trim(),
            store,
            phone,
            accessToken,
            accessUrl: `/order/${accessToken}`,
        };
    }
    /**
     * 更新销售人员信息（改密或禁用时同 batch 原子递增 token_version 并吊销活跃会话）
     * @param id 销售人员 ID
     * @param data 更新数据
     * @param options 可选配置
     * @returns 是否成功
     */
    async update(id, data, options = {}) {
        const updateData = {};
        if (data.name !== undefined) {
            updateData.name = data.name.trim();
        }
        if (data.store !== undefined) {
            updateData.store = data.store || null;
        }
        if (data.phone !== undefined) {
            updateData.phone = data.phone || null;
        }
        const shouldBumpTokenVersion = Boolean(data.password) || data.isActive === false;
        if (data.password) {
            const passwordHash = await hashPassword(data.password, this.passwordPepper);
            updateData.password_hash = passwordHash;
        }
        if (data.isActive !== undefined) {
            updateData.is_active = data.isActive ? 1 : 0;
        }
        const safeKeys = Object.keys(updateData).filter((k) => ALLOWED_UPDATE_COLUMNS.has(k));
        if (safeKeys.length === 0)
            return false;
        const filteredUpdateData = Object.fromEntries(safeKeys.map((k) => [k, updateData[k]]));
        const timestamp = options.timestamp ?? now();
        filteredUpdateData.updated_at = timestamp;
        const { clause, values } = buildSetClause(filteredUpdateData);
        const versionClause = shouldBumpTokenVersion
            ? ', token_version = COALESCE(token_version, 1) + 1'
            : '';
        const updateStatement = this.db
            .prepare(`
            UPDATE salespersons SET ${clause}${versionClause} WHERE id = ?
        `)
            .bind(...values, id);
        const shouldRevokeSessions = shouldBumpTokenVersion && options.revokeSessions !== false;
        const extraStatements = Array.isArray(options.extraBatchStatements)
            ? options.extraBatchStatements
            : [];
        let result;
        if ((shouldRevokeSessions || extraStatements.length > 0) && typeof this.db.batch === 'function') {
            const batchStatements = [updateStatement];
            if (shouldRevokeSessions) {
                const revokeReason =
                    options.revokeReason ||
                    (data.isActive === false ? 'admin_disabled' : 'admin_password_reset');
                const sessionRepo = new SalesSessionRepository(this.db);
                batchStatements.push(
                    sessionRepo.buildRevokeAllForSalespersonStatement(
                        id,
                        revokeReason,
                        timestamp
                    )
                );
            }
            if (extraStatements.length > 0) {
                batchStatements.push(...extraStatements);
            }
            const [updateResult] = await this.db.batch(batchStatements);
            result = updateResult;
        } else {
            result = await updateStatement.run();
        }
        if (hasChanges(result))
            return true;
        const existing = await this.db.prepare('SELECT id FROM salespersons WHERE id = ?').bind(id).first();
        return Boolean(existing);
    }
    /**
     * 删除销售人员
     * @param id 销售人员 ID
     * @returns 是否成功
     */
    async delete(id) {
        const result = await this.db
            .prepare(`
            DELETE FROM salespersons WHERE id = ?
        `)
            .bind(id)
            .run();
        return hasChanges(result);
    }
    /**
     * 重置凭据并强制失效全部活跃会话（同 batch 原子递增 token_version、轮换内部 access_token 并吊销活跃会话）
     * @param id 销售人员 ID
     * @param options 可选配置
     * @returns 新的内部访问令牌
     */
    async resetAccessToken(id, options = {}) {
        const newToken = generateShareToken(12);
        const timestamp = options.timestamp ?? now();
        const resetStatement = this.db
            .prepare(`
            UPDATE salespersons
            SET access_token = ?,
                token_version = COALESCE(token_version, 1) + 1,
                updated_at = ?
            WHERE id = ?
        `)
            .bind(newToken, timestamp, id);
        const shouldRevokeSessions = options.revokeSessions !== false;
        const extraStatements = Array.isArray(options.extraBatchStatements)
            ? options.extraBatchStatements
            : [];
        let result;
        if ((shouldRevokeSessions || extraStatements.length > 0) && typeof this.db.batch === 'function') {
            const batchStatements = [resetStatement];
            if (shouldRevokeSessions) {
                const revokeReason = options.revokeReason || 'admin_force_logout';
                const sessionRepo = new SalesSessionRepository(this.db);
                batchStatements.push(
                    sessionRepo.buildRevokeAllForSalespersonStatement(
                        id,
                        revokeReason,
                        timestamp
                    )
                );
            }
            if (extraStatements.length > 0) {
                batchStatements.push(...extraStatements);
            }
            const [resetResult] = await this.db.batch(batchStatements);
            result = resetResult;
        } else {
            result = await resetStatement.run();
        }
        if (!hasChanges(result))
            throw new NotFoundError('Salesperson not found');
        return newToken;
    }
    /**
     * 验证该用户是否有关联订单（含已归档订单，用于物理删除前防止触发 orders 外键 RESTRICT 崩溃）
     * @param id 销售人员 ID
     * @returns 是否有订单
     */
    async hasOrders(id) {
        const result = await this.db
            .prepare(`
            SELECT COUNT(*) as count FROM orders WHERE salesperson_id = ?
        `)
            .bind(id)
            .first();
        return (result?.count ?? 0) > 0;
    }
    /**
     * 记录登录信息
     * @param id 销售人员 ID
     * @param ip 登录 IP
     * @param device 登录设备
     * @returns 是否成功
     */
    async recordLogin(id, ip, device) {
        const result = await this.db
            .prepare(`
            UPDATE salespersons
            SET last_login_at = ?, last_login_ip = ?, last_login_device = ?, updated_at = ?
            WHERE id = ?
        `)
            .bind(now(), ip || null, device || null, now(), id)
            .run();
        return hasChanges(result);
    }
    /**
     * 验证密码并在需要时自动迁移哈希格式
     * @param salespersonId 销售人员 ID
     * @param password 原始密码
     * @param encodedHash 存储的密码哈希
     * @returns 密码是否匹配
     */
    async verifyAndMigratePassword(salespersonId, password, encodedHash) {
        const matchesPrimary = await verifyPassword(password, encodedHash, this.passwordPepper);
        if (matchesPrimary) {
            if (passwordHashNeedsMigration(encodedHash)) {
                const upgradedHash = await hashPassword(password, this.passwordPepper);
                await this.db.prepare('UPDATE salespersons SET password_hash = ?, updated_at = ? WHERE id = ?')
                    .bind(upgradedHash, now(), salespersonId)
                    .run();
            }
            return true;
        }
        if (this.legacyPasswordPepper) {
            const matchesLegacy = await verifyPassword(password, encodedHash, this.legacyPasswordPepper);
            if (matchesLegacy) {
                const upgradedHash = await hashPassword(password, this.passwordPepper);
                await this.db.prepare('UPDATE salespersons SET password_hash = ?, updated_at = ? WHERE id = ?')
                    .bind(upgradedHash, now(), salespersonId)
                    .run();
                return true;
            }
        }
        return false;
    }
    /**
     * 获取销售业绩排行榜
     * @param params 排行参数
     * @returns 排行数据
     */
    async getRanking({ days, sortBy = 'order_count', limit = 20, storeIds = null } = {}) {
        const safeLimit = Math.max(1, Math.min(100, limit || 20));
        if (Array.isArray(storeIds) && storeIds.length === 0) {
            return [];
        }
        // 构建时间与门店过滤条件
        let timeFilter = '';
        let orderStoreFilter = '';
        let salespersonStoreFilter = '';
        const orderBindings = [];
        const salespersonBindings = [];
        if (days && [7, 30, 90].includes(days)) {
            const cutoff = Date.now() - days * MS_PER_DAY;
            timeFilter = 'AND o.created_at >= ?';
            orderBindings.push(cutoff);
        }
        if (Array.isArray(storeIds)) {
            const uniqueStoreIds = [...new Set(storeIds.map((id) => String(id || '').trim()).filter(Boolean))];
            if (uniqueStoreIds.length === 0) {
                return [];
            }
            const storeIdsJson = JSON.stringify(uniqueStoreIds);
            orderStoreFilter = 'AND o.store_id IN (SELECT value FROM json_each(?))';
            orderBindings.push(storeIdsJson);
            salespersonStoreFilter = `AND (s.store_id IN (SELECT value FROM json_each(?)) OR EXISTS (
              SELECT 1 FROM user_role_assignments ura
              WHERE ura.user_id = s.user_id AND ura.scope_type = 'store' AND ura.scope_id IN (SELECT value FROM json_each(?))
            ))`;
            salespersonBindings.push(storeIdsJson, storeIdsJson);
        }
        // 排序字段映射
        const sortColumn = sortBy === 'avg_monthly' ? 'avg_monthly' : 'order_count';
        // 计算销售人员的活跃月数用于平均值
        const sql = `
      SELECT
        s.id,
        s.name,
        s.store,
        COALESCE(oc.order_count, 0) AS order_count,
        CASE
          WHEN COALESCE(oc.order_count, 0) = 0 THEN 0
          ELSE ROUND(
            CAST(COALESCE(oc.order_count, 0) AS REAL) /
            MAX(1, CAST((julianday('now') - julianday(s.created_at / 1000, 'unixepoch')) / 30.0 AS INTEGER)),
            2
          )
        END AS avg_monthly
      FROM salespersons s
      LEFT JOIN (
        SELECT salesperson_id, COUNT(*) AS order_count
        FROM orders o
        WHERE o.archived_at IS NULL ${timeFilter} ${orderStoreFilter}
        GROUP BY salesperson_id
      ) oc ON oc.salesperson_id = s.id
      WHERE s.is_active = 1 ${salespersonStoreFilter}
      ORDER BY ${sortColumn} DESC, s.name ASC
      LIMIT ?
    `;
        const result = await this.db
            .prepare(sql)
            .bind(...orderBindings, ...salespersonBindings, safeLimit)
            .all();
        return result.results || [];
    }
}
