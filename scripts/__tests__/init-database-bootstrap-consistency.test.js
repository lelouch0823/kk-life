import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const MIGRATIONS_DIR = path.resolve(ROOT, 'migrations');
const LEGACY_MIGRATIONS_DIR = path.resolve(ROOT, 'scripts/migrations');
const INIT_SCHEMA_PATH = path.resolve(ROOT, 'scripts/init-database.sql');
const ENTITIES_TYPES_PATH = path.resolve(ROOT, 'functions/types/entities.ts');

function loadInitSchema() {
  return fs.readFileSync(INIT_SCHEMA_PATH, 'utf8');
}

function listMigrationFiles() {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .sort();
}

function parseMigrationPrefix(fileName) {
  const match = String(fileName).match(/^(\d+)_/);
  return match ? Number.parseInt(match[1], 10) : -1;
}

function extractCreateTableBlock(sql, tableName) {
  const escapedTableName = tableName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `CREATE TABLE IF NOT EXISTS\\s+${escapedTableName}\\s*\\([\\s\\S]*?\\n\\);`,
    'i'
  );
  return sql.match(pattern)?.[0] || '';
}

function stripSqlComments(sql) {
  return String(sql || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--[^\n]*/g, '');
}

function normalizeSql(sql) {
  return stripSqlComments(sql)
    .replace(/\bIF\s+NOT\s+EXISTS\s+/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)\s*/g, ') ')
    .replace(/\s*;\s*/g, '; ')
    .replace(/"/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractCheckConstraints(sql) {
  const clean = stripSqlComments(sql);
  const checks = [];
  const re = /\bCHECK\s*\(/gi;
  let match;
  while ((match = re.exec(clean)) !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    while (i < clean.length && depth > 0) {
      if (clean[i] === "'") {
        i++;
        while (i < clean.length) {
          if (clean[i] === "'" && clean[i + 1] === "'") {
            i += 2;
            continue;
          }
          if (clean[i] === "'") break;
          i++;
        }
      } else if (clean[i] === '(') {
        depth++;
      } else if (clean[i] === ')') {
        depth--;
      }
      i++;
    }
    const expr = normalizeSql(clean.slice(start, i - 1));
    checks.push(expr);
  }
  return checks.sort();
}

function normalizeDefaultValue(val) {
  if (val === null || val === undefined) return null;
  return String(val).replace(/\s+/g, ' ').trim();
}

function extractSchemaSnapshot(db) {
  const rows = db
    .prepare(
      `SELECT type, name, tbl_name, sql
       FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
       ORDER BY type, name`
    )
    .all();

  const virtualTables = rows
    .filter((row) => row.type === 'table' && /^CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql))
    .map((row) => row.name)
    .sort();
  const shadowPrefixes = virtualTables.map((name) => `${name}_`);

  const tableRows = rows.filter(
    (row) =>
      row.type === 'table' &&
      !shadowPrefixes.some((prefix) => row.name.startsWith(prefix))
  );
  const tables = tableRows.map((row) => row.name).sort();
  const baseTables = tables.filter((name) => !virtualTables.includes(name));
  const tableSqlByName = Object.fromEntries(tableRows.map((row) => [row.name, row.sql]));

  const columnsByTable = {};
  const foreignKeysByTable = {};
  const checksByTable = {};

  for (const table of baseTables) {
    const cols = db.prepare(`PRAGMA table_info("${table}")`).all();
    columnsByTable[table] = cols.map((col) => ({
      name: col.name,
      type: String(col.type || '').toUpperCase(),
      notnull: Number(col.notnull || 0),
      dflt_value: normalizeDefaultValue(col.dflt_value),
      pk: Number(col.pk || 0),
    }));

    const fkRows = db.prepare(`PRAGMA foreign_key_list("${table}")`).all();
    foreignKeysByTable[table] = fkRows
      .map((fk) => ({
        table: fk.table,
        from: fk.from,
        to: fk.to,
        on_update: String(fk.on_update || '').toUpperCase(),
        on_delete: String(fk.on_delete || '').toUpperCase(),
        match: String(fk.match || '').toUpperCase(),
      }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

    checksByTable[table] = extractCheckConstraints(tableSqlByName[table]);
  }

  const viewRows = rows.filter((row) => row.type === 'view');
  const views = viewRows.map((row) => row.name).sort();
  const viewSqlByName = Object.fromEntries(
    viewRows.map((row) => [row.name, normalizeSql(row.sql)])
  );

  const indexRows = rows.filter((row) => row.type === 'index');
  const indexes = indexRows.map((row) => row.name).sort();
  const indexSqlByName = Object.fromEntries(
    indexRows.map((row) => [row.name, normalizeSql(row.sql)])
  );

  const triggerRows = rows.filter((row) => row.type === 'trigger');
  const triggers = triggerRows.map((row) => row.name).sort();
  const triggerSqlByName = Object.fromEntries(
    triggerRows.map((row) => [row.name, normalizeSql(row.sql)])
  );

  return {
    tables,
    baseTables,
    virtualTables,
    columnsByTable,
    foreignKeysByTable,
    checksByTable,
    views,
    viewSqlByName,
    indexes,
    indexSqlByName,
    triggers,
    triggerSqlByName,
  };
}

function parseEntitiesTypeMap() {
  const source = fs.readFileSync(ENTITIES_TYPES_PATH, 'utf8');
  const sf = ts.createSourceFile('entities.ts', source, ts.ScriptTarget.Latest, true);
  const interfaces = new Map();
  let tableRowMap = null;

  for (const stmt of sf.statements) {
    if (!ts.isInterfaceDeclaration(stmt)) continue;
    const fields = new Map();
    for (const member of stmt.members) {
      if (ts.isPropertySignature(member) && member.name) {
        const name = member.name.getText(sf).replace(/^['"]|['"]$/g, '');
        const typeText = member.type ? member.type.getText(sf).trim() : '';
        fields.set(name, {
          typeText,
          optional: Boolean(member.questionToken),
          nullable: /\bnull\b/.test(typeText),
        });
      }
    }
    if (stmt.name.text === 'DatabaseTableRowMap') {
      tableRowMap = new Map(
        [...fields.entries()].map(([tableName, info]) => [tableName, info.typeText])
      );
    } else {
      interfaces.set(stmt.name.text, fields);
    }
  }

  return { interfaces, tableRowMap };
}

function buildMigratedDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const file of listMigrationFiles()) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    try {
      db.exec(sql);
    } catch (error) {
      throw new Error(`Migration ${file} failed in SQLite: ${error.message}`);
    }
  }
  return db;
}

describe('init-database bootstrap consistency', () => {
  it('defines fulfillment, delivery, and returns persistence for order redesign', () => {
    const sql = loadInitSchema();
    const ordersSql = extractCreateTableBlock(sql, 'orders');
    const returnsSql = extractCreateTableBlock(sql, 'order_returns');
    const inventoryEventsSql = extractCreateTableBlock(sql, 'inventory_events');

    expect(ordersSql).toMatch(
      /\bfulfillment_status\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+'unfulfilled'/i
    );
    expect(ordersSql).toMatch(/\bdelivery_status\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+'not_shipped'/i);
    expect(returnsSql).toMatch(/CREATE TABLE IF NOT EXISTS\s+order_returns\s*\(/i);
    expect(returnsSql).toMatch(/\border_id\s+TEXT\s+NOT\s+NULL\b/i);
    expect(returnsSql).toMatch(/\border_line_id\s+TEXT\s+NOT\s+NULL\b/i);
    expect(returnsSql).toMatch(/\bvariant_id\s+TEXT\b/i);
    expect(returnsSql).toMatch(/\bquantity\s+INTEGER\s+NOT\s+NULL\b/i);
    expect(returnsSql).toMatch(/\bstatus\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+'requested'/i);
    expect(inventoryEventsSql).toMatch(/'order_return_restock'/i);
  });

  it('defines prerequisite tables referenced by Task 1 foundation FKs', () => {
    const sql = loadInitSchema();

    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS\s+product_variants\s*\(/i);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS\s+purchase_orders\s*\(/i);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS\s+purchase_order_items\s*\(/i);
    expect(sql).toMatch(/\bpre_order_id\b/i);
    expect(sql).not.toMatch(/\bcustomer_order_id\b/i);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS\s+inventory_ledger\s*\(/i);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS\s+inventory_balances\s*\(/i);
  });

  it('defines purchase_order_items receipt progress columns for partial receipt flows', () => {
    const sql = loadInitSchema();
    const tableSql = extractCreateTableBlock(sql, 'purchase_order_items');

    expect(tableSql).toMatch(/CREATE TABLE IF NOT EXISTS\s+purchase_order_items\s*\(/i);
    expect(tableSql).toMatch(/\breceived_qty\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+0\b/i);
    expect(tableSql).toMatch(/\bcancelled_qty\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+0\b/i);
    expect(tableSql).toMatch(
      /\bdisplay_status\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+'open'\s+CHECK\s*\(\s*display_status\s+IN\s*\(/i
    );
    expect(tableSql).toMatch(/'partially_received'/i);
    expect(tableSql).toMatch(/'received'/i);
    expect(tableSql).toMatch(/'cancelled'/i);
  });

  it('defines command idempotency and outbox tables for receipt delivery', () => {
    const sql = loadInitSchema();
    const commandSql = extractCreateTableBlock(sql, 'command_idempotency');
    const outboxSql = extractCreateTableBlock(sql, 'domain_outbox');
    const jobsSql = extractCreateTableBlock(sql, 'outbox_consumer_jobs');

    expect(commandSql).toMatch(/CREATE TABLE IF NOT EXISTS\s+command_idempotency\s*\(/i);
    expect(commandSql).toMatch(/\bcommand_type\s+TEXT\s+NOT\s+NULL\b/i);
    expect(commandSql).toMatch(/\bidempotency_key\s+TEXT\s+NOT\s+NULL\b/i);
    expect(commandSql).toMatch(/\brequest_fingerprint\s+TEXT\s+NOT\s+NULL\b/i);
    expect(commandSql).toMatch(/'failed'/i);

    expect(outboxSql).toMatch(/CREATE TABLE IF NOT EXISTS\s+domain_outbox\s*\(/i);
    expect(outboxSql).toMatch(/\bevent_type\s+TEXT\s+NOT\s+NULL\b/i);
    expect(outboxSql).toMatch(/\bcommand_id\s+TEXT\s+NOT\s+NULL\b/i);
    expect(outboxSql).toMatch(/\bsequence_in_command\s+INTEGER\s+NOT\s+NULL\b/i);

    expect(jobsSql).toMatch(/CREATE TABLE IF NOT EXISTS\s+outbox_consumer_jobs\s*\(/i);
    expect(jobsSql).toMatch(/\bconsumer_name\s+TEXT\s+NOT\s+NULL\b/i);
    expect(jobsSql).toMatch(/\bevent_id\s+TEXT\s+NOT\s+NULL\b/i);
    expect(jobsSql).toMatch(/\bleased_until\s+INTEGER\b/i);
  });

  it('defines first-batch performance indexes for hot read paths', () => {
    const sql = loadInitSchema();

    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_spaces_share_mode ON spaces(share_mode)');
    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS idx_notifications_receiver_read_created ON notifications(receiver, is_read, created_at DESC)'
    );
    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS idx_space_files_space_section_sort ON space_files(space_id, section, sort_order)'
    );
    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS idx_space_access_logs_space_time ON space_access_logs(space_id, accessed_at DESC)'
    );
    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS idx_orders_salesperson_created ON orders(salesperson_id, created_at DESC)'
    );
    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS idx_orders_salesperson_status_created ON orders(salesperson_id, status, created_at DESC)'
    );
    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS idx_order_lines_order_created ON order_lines(order_id, created_at ASC)'
    );
    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS idx_order_lines_variant_status_created ON order_lines(variant_id, display_status, created_at ASC)'
    );
  });

  it('defines recycle-bin columns and hot-path indexes for files and folders', () => {
    const sql = loadInitSchema();
    const foldersSql = extractCreateTableBlock(sql, 'folders');
    const filesSql = extractCreateTableBlock(sql, 'files');

    expect(foldersSql).toMatch(/\bis_deleted\s+INTEGER(?:\s+NOT\s+NULL)?\s+DEFAULT\s+0\b/i);
    expect(foldersSql).toMatch(/\bdeleted_at\s+INTEGER\b/i);
    expect(filesSql).toMatch(/\bis_deleted\s+INTEGER(?:\s+NOT\s+NULL)?\s+DEFAULT\s+0\b/i);
    expect(filesSql).toMatch(/\bdeleted_at\s+INTEGER\b/i);

    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS idx_files_folder_deleted_created ON files(folder_id, is_deleted, created_at DESC)'
    );
    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS idx_files_original_hash_deleted ON files(original_hash, is_deleted)'
    );
    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS idx_folders_parent_deleted_created ON folders(parent_id, is_deleted, created_at DESC)'
    );
    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS idx_folders_deleted_name ON folders(is_deleted, name)'
    );
  });

  it('defines order_summary_projection bootstrap table, indexes, and refresh triggers', () => {
    const sql = loadInitSchema();
    const projectionSql = extractCreateTableBlock(sql, 'order_summary_projection');

    expect(projectionSql).toMatch(/CREATE TABLE IF NOT EXISTS\s+order_summary_projection\s*\(/i);
    expect(projectionSql).toMatch(/\border_id\s+TEXT\s+PRIMARY\s+KEY\b/i);
    expect(projectionSql).toMatch(/\bdisplay_status\s+TEXT\b/i);
    expect(projectionSql).toMatch(/\bsnapshot_name\s+TEXT\b/i);
    expect(projectionSql).toMatch(/\bordered_qty\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+0\b/i);
    expect(projectionSql).toMatch(/\bshipped_qty\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+0\b/i);
    expect(projectionSql).toMatch(/\breturned_qty\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+0\b/i);
    expect(projectionSql).toMatch(/\bcancelled_qty\s+INTEGER\s+NOT\s+NULL\s+DEFAULT\s+0\b/i);
    expect(projectionSql).toMatch(/\beffective_delivery_status\s+TEXT\s+NOT\s+NULL\b/i);
    expect(projectionSql).toMatch(/\bupdated_at\s+INTEGER\s+NOT\s+NULL\b/i);
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_order_summary_projection_display_status');
    expect(sql).toContain(
      'CREATE INDEX IF NOT EXISTS idx_order_summary_projection_effective_delivery_status'
    );
    expect(sql).toContain('CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_orders_ai');
    expect(sql).toContain('CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_orders_au');
    expect(sql).toContain(
      'CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_lines_ai'
    );
    expect(sql).toContain(
      'CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_lines_au'
    );
    expect(sql).toContain(
      'CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_lines_ad'
    );
    expect(sql).toContain(
      'CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_returns_ai'
    );
    expect(sql).toContain(
      'CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_returns_au'
    );
    expect(sql).toContain(
      'CREATE TRIGGER IF NOT EXISTS trg_order_summary_projection_order_returns_ad'
    );
    expect(sql).toMatch(
      /CREATE TRIGGER IF NOT EXISTS\s+trg_order_summary_projection_order_lines_au[\s\S]*OLD\.order_id/i
    );
    expect(sql).toMatch(
      /CREATE TRIGGER IF NOT EXISTS\s+trg_order_summary_projection_order_returns_au[\s\S]*OLD\.order_id/i
    );
  });

  it('defines order_payloads sidecar and lightweight order summary columns', () => {
    const sql = loadInitSchema();
    const ordersSql = extractCreateTableBlock(sql, 'orders');
    const payloadsSql = extractCreateTableBlock(sql, 'order_payloads');

    expect(ordersSql).toMatch(/\bsummary_name\s+TEXT\b/i);
    expect(ordersSql).toMatch(/\bsummary_brand\s+TEXT\b/i);
    expect(ordersSql).toMatch(/\bsummary_sku\s+TEXT\b/i);
    expect(payloadsSql).toMatch(/CREATE TABLE IF NOT EXISTS\s+order_payloads\s*\(/i);
    expect(payloadsSql).toMatch(/\border_id\s+TEXT\s+PRIMARY\s+KEY\b/i);
    expect(payloadsSql).toMatch(/\boriginal_data\s+TEXT\s+NOT\s+NULL\b/i);
    expect(payloadsSql).toMatch(/\bcurrent_data\s+TEXT\s+NOT\s+NULL\b/i);
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_order_payloads_updated_at');
  });

  it('rejects duplicated unique, plain, and PK-overlapping redundant indexes', () => {
    const sql = loadInitSchema();

    expect(sql).not.toContain('CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)');
    expect(sql).not.toContain(
      'CREATE INDEX IF NOT EXISTS idx_api_keys_value ON api_keys(key_value)'
    );
    expect(sql).not.toContain('CREATE INDEX IF NOT EXISTS idx_products_sku ON products(sku)');
    expect(sql).not.toContain('CREATE INDEX IF NOT EXISTS idx_products_slug ON products(slug)');
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS idx_products_slug ON products(slug)');
    expect(sql).not.toContain('CREATE UNIQUE INDEX IF NOT EXISTS idx_products_slug_unique');
    expect(sql).not.toContain(
      'CREATE INDEX IF NOT EXISTS idx_variants_sku ON product_variants(sku)'
    );
    expect(sql).not.toContain(
      'CREATE INDEX IF NOT EXISTS idx_salespersons_token ON salespersons(access_token)'
    );
    expect(sql).not.toContain(
      'CREATE INDEX IF NOT EXISTS idx_salespersons_wechat_openid ON salespersons(wechat_openid)'
    );
    expect(sql).not.toContain('CREATE INDEX IF NOT EXISTS idx_orders_no ON orders(order_no)');
    expect(sql).not.toContain(
      'CREATE INDEX IF NOT EXISTS idx_purchase_orders_no ON purchase_orders(po_no)'
    );
    expect(sql).not.toContain(
      'CREATE INDEX IF NOT EXISTS idx_folders_share_token ON folders(share_token)'
    );
    expect(sql).not.toContain(
      'CREATE INDEX IF NOT EXISTS idx_albums_share_token ON albums(share_token)'
    );
    expect(sql).not.toContain(
      'CREATE INDEX IF NOT EXISTS idx_spaces_share_token ON spaces(share_token)'
    );
    expect(sql).not.toContain(
      'CREATE INDEX IF NOT EXISTS idx_purchase_receipt_reversals_original_receipt'
    );
    expect(sql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_purchase_receipt_reversals_original_receipt_unique'
    );
    // 0107 清理的 4 个冗余索引不得再存在
    expect(sql).not.toContain('idx_products_spu');
    expect(sql).not.toContain('idx_space_shares_space_salesperson');
    expect(sql).not.toContain('idx_variant_images_variant_sort');
    expect(sql).not.toMatch(/CREATE INDEX IF NOT EXISTS idx_oauth_tokens_refresh\b/);
    expect(sql).toContain('idx_oauth_tokens_refresh_unique');
  });
});

describe('SQLite full migration replay and bootstrap parity', () => {
  it('applies all migrations 0001..latest cleanly and matches scripts/init-database.sql across all tables, columns, FKs, CHECKs, normalized indexes/views/triggers, and seeds', () => {
    const migratedDb = buildMigratedDatabase();
    const bootstrapDb = new DatabaseSync(':memory:');
    bootstrapDb.exec('PRAGMA foreign_keys = ON;');
    const initSql = loadInitSchema();

    // 验证 init-database.sql 可完整执行且支持幂等重放
    bootstrapDb.exec(initSql);
    bootstrapDb.exec(initSql);

    const migrated = extractSchemaSnapshot(migratedDb);
    const bootstrapped = extractSchemaSnapshot(bootstrapDb);

    expect(migrated.baseTables.length).toBeGreaterThanOrEqual(91);
    expect(bootstrapped.tables).toEqual(migrated.tables);
    expect(bootstrapped.virtualTables).toEqual(migrated.virtualTables);
    expect(bootstrapped.views).toEqual(migrated.views);
    expect(bootstrapped.indexes).toEqual(migrated.indexes);
    expect(bootstrapped.triggers).toEqual(migrated.triggers);

    // 全量基表：列定义、外键约束、CHECK 约束规范化对拍
    for (const table of migrated.baseTables) {
      expect(bootstrapped.columnsByTable[table], `Column mismatch on table "${table}"`).toEqual(
        migrated.columnsByTable[table]
      );
      expect(
        bootstrapped.foreignKeysByTable[table],
        `Foreign key mismatch on table "${table}"`
      ).toEqual(migrated.foreignKeysByTable[table]);
      expect(
        bootstrapped.checksByTable[table],
        `CHECK constraint mismatch on table "${table}"`
      ).toEqual(migrated.checksByTable[table]);
    }

    // 全量显式索引：规范化完整 SQL 对拍（含 UNIQUE、排序方向与 partial WHERE 谓词）
    for (const idxName of migrated.indexes) {
      expect(
        bootstrapped.indexSqlByName[idxName],
        `Normalized index SQL mismatch on "${idxName}"`
      ).toEqual(migrated.indexSqlByName[idxName]);
    }

    // 全量视图：规范化完整 SQL 对拍
    for (const viewName of migrated.views) {
      expect(
        bootstrapped.viewSqlByName[viewName],
        `Normalized view SQL mismatch on "${viewName}"`
      ).toEqual(migrated.viewSqlByName[viewName]);
    }

    // 全量触发器：规范化完整定义体对拍
    for (const triggerName of migrated.triggers) {
      expect(
        bootstrapped.triggerSqlByName[triggerName],
        `Normalized trigger SQL mismatch on "${triggerName}"`
      ).toEqual(migrated.triggerSqlByName[triggerName]);
    }

    // 验证 products 表已移除历史业务字段，且 0107 已清理 4 个冗余索引
    const productCols = migrated.columnsByTable.products.map((col) => col.name);
    expect(productCols).not.toContain('status');
    expect(productCols).not.toContain('price');
    expect(productCols).not.toContain('stock_quantity');
    expect(migrated.indexes).not.toContain('idx_products_spu');
    expect(migrated.indexes).not.toContain('idx_space_shares_space_salesperson');
    expect(migrated.indexes).not.toContain('idx_variant_images_variant_sort');
    expect(migrated.indexes).not.toContain('idx_oauth_tokens_refresh');

    // 验证 0114..0117 关键治理项已同步：新增列/表、16 个冗余前缀索引已清理、触发器与系统种子行就位
    const oauthTokenCols = migrated.columnsByTable.oauth_tokens.map((col) => col.name);
    const blobCols = migrated.columnsByTable.blobs.map((col) => col.name);
    expect(oauthTokenCols).toContain('revoked_at');
    expect(blobCols).toContain('gc_eligible_at');
    expect(migrated.tables).toContain('email_delivery_logs');
    expect(migrated.indexes).toContain('idx_files_storage_key_deleted');
    expect(migrated.indexes).toContain('idx_visual_search_snapshots_single_active');
    expect(migrated.indexes).toContain('idx_vuc_system_code_norm_active');
    for (const droppedIndex of [
      'idx_album_files_album',
      'idx_files_original_hash',
      'idx_files_folder',
      'idx_folders_is_deleted',
      'idx_folders_parent',
      'idx_order_files_order',
      'idx_order_lines_variant_id',
      'idx_order_lines_order_id',
      'idx_orders_status',
      'idx_orders_salesperson',
      'idx_product_categories_product',
      'idx_product_dimension_values_dimension',
      'idx_product_dimensions_product',
      'idx_space_access_logs_space',
      'idx_space_files_space',
      'idx_variant_images_variant',
    ]) {
      expect(migrated.indexes).not.toContain(droppedIndex);
    }
    expect(migrated.triggers).toContain('trg_orders_variant_binding_insert');
    expect(migrated.triggers).toContain('trg_orders_variant_binding_update');
    expect(migrated.triggers).toContain('trg_payments_type_amount_sign_insert');
    expect(migrated.triggers).toContain('trg_payments_type_amount_sign_update');
    expect(migrated.triggers).toContain('trg_visual_search_quota_scope_insert');
    expect(migrated.triggers).toContain('trg_visual_search_quota_scope_update');

    // 验证 0123 SOTA 安全与一致性治理表、列与索引已同步
    expect(migrated.tables).toContain('login_lockouts');
    expect(migrated.tables).toContain('store_inventory_ledger');
    expect(migrated.tables).toContain('webhook_deliveries');
    expect(migrated.tables).toContain('ai_rate_limit_buckets');
    expect(oauthTokenCols).toContain('family_id');
    expect(blobCols).toEqual(
      expect.arrayContaining(['storage_key', 'gc_state', 'gc_lease_until', 'gc_token'])
    );
    expect(migrated.columnsByTable.ai_action_sessions.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        'version',
        'lease_until',
        'idempotency_key',
        'actor_scope_hash',
        'effect_status',
      ])
    );
    expect(migrated.columnsByTable.outbox_consumer_jobs.map((c) => c.name)).toContain(
      'lease_epoch'
    );
    expect(migrated.columnsByTable.purchase_orders.map((c) => c.name)).toContain(
      'cost_allocation_version'
    );
    expect(migrated.columnsByTable.purchase_order_items.map((c) => c.name)).toContain(
      'settled_landed_cost'
    );
    expect(migrated.columnsByTable.stocktake_items.map((c) => c.name)).toContain('counted_at');
    expect(migrated.columnsByTable.product_image_embeddings.map((c) => c.name)).toEqual(
      expect.arrayContaining(['leased_by', 'lease_until'])
    );
    expect(migrated.columnsByTable.visual_search_snapshots.map((c) => c.name)).toContain(
      'content_fingerprint'
    );
    expect(migrated.indexes).toContain('idx_api_keys_key_hash');
    expect(migrated.indexes).toContain('idx_blobs_gc_state_eligible');
    expect(migrated.indexes).toContain('idx_ai_action_sessions_idempotency_key');
    expect(migrated.indexes).toContain('idx_email_delivery_logs_created_at');

    // 验证 0124 唯一主理人（Owner）列与唯一部分索引已同步
    expect(migrated.columnsByTable.users.map((c) => c.name)).toContain('is_owner');
    expect(migrated.indexes).toContain('idx_users_single_owner');

    // 验证 0125 user_role_assignments 表 CHECK 约束包含 buyer 且 0126 全部 4 个投影触发器双库一致
    const migratedUraSql = String(
      migratedDb
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user_role_assignments'")
        .get()?.sql || ''
    );
    const bootstrapUraSql = String(
      bootstrapDb
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user_role_assignments'")
        .get()?.sql || ''
    );
    expect(migratedUraSql).toContain("'buyer'");
    expect(bootstrapUraSql).toContain("'buyer'");
    for (const triggerName of [
      'trg_users_sync_salesperson_projection',
      'trg_ura_sync_salesperson_active_ai',
      'trg_ura_sync_salesperson_active_au',
      'trg_ura_sync_salesperson_active_ad',
    ]) {
      expect(migrated.triggers).toContain(triggerName);
      expect(bootstrapped.triggers).toContain(triggerName);
    }

    // 验证 idx_vuc_system_code_norm_active 已升级为唯一索引
    const vucUniqueIdx = migratedDb
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_vuc_system_code_norm_active'")
      .get();
    expect(String(vucUniqueIdx?.sql || '')).toMatch(/CREATE\s+UNIQUE\s+INDEX/i);

    // 验证 0129 领域不变量与成本分摊台账表/列/索引已同步
    expect(migrated.tables).toContain('order_line_reservations');
    expect(migrated.tables).toContain('purchase_order_cost_allocations');
    expect(migrated.columnsByTable.stocktake_items.map((c) => c.name)).toContain(
      'resolution_status'
    );
    expect(migrated.indexes).toContain('idx_order_line_reservations_order');
    expect(migrated.indexes).toContain('idx_order_line_reservations_variant_held');
    expect(migrated.indexes).toContain('idx_po_cost_allocations_po_version_pending');
    expect(migrated.indexes).toContain('idx_po_cost_allocations_item_applied');

    // 验证 0130 索引治理与 files/folders.is_deleted 防 NULL 触发器已同步
    expect(migrated.indexes).toContain('idx_files_active_created');
    expect(migrated.indexes).not.toContain('idx_files_is_deleted');
    expect(migrated.indexes).not.toContain('idx_spaces_parent');
    for (const triggerName of [
      'trg_files_reject_null_is_deleted_insert',
      'trg_files_reject_null_is_deleted_update',
      'trg_folders_reject_null_is_deleted_insert',
      'trg_folders_reject_null_is_deleted_update',
    ]) {
      expect(migrated.triggers).toContain(triggerName);
      expect(bootstrapped.triggers).toContain(triggerName);
    }

    // 验证系统基础种子数据（folders / SystemSettings / 0112 标准品类树 78 条）双库一致
    const seedFolderIds = bootstrapDb
      .prepare("SELECT id FROM folders WHERE id IN ('root', 'sys_root', 'sys_products') ORDER BY id")
      .all()
      .map((row) => row.id);
    expect(seedFolderIds).toEqual(['root', 'sys_products', 'sys_root']);

    const migratedSettings = migratedDb
      .prepare('SELECT "key", "value", "category" FROM SystemSettings ORDER BY "key"')
      .all();
    const bootstrapSettings = bootstrapDb
      .prepare('SELECT "key", "value", "category" FROM SystemSettings ORDER BY "key"')
      .all();
    expect(bootstrapSettings).toEqual(migratedSettings);

    const migratedCategories = migratedDb
      .prepare('SELECT id, name, parent_id, sort_order FROM categories ORDER BY id')
      .all();
    const bootstrapCategories = bootstrapDb
      .prepare('SELECT id, name, parent_id, sort_order FROM categories ORDER BY id')
      .all();
    expect(migratedCategories).toHaveLength(78);
    expect(bootstrapCategories).toEqual(migratedCategories);

    migratedDb.close();
    bootstrapDb.close();
  });

  it('keeps functions/types/entities.ts DatabaseTableRowMap 100% synchronized with all base tables, columns, and nullability', () => {
    const migratedDb = buildMigratedDatabase();
    const migrated = extractSchemaSnapshot(migratedDb);
    const { interfaces, tableRowMap } = parseEntitiesTypeMap();

    expect(tableRowMap, 'DatabaseTableRowMap interface must exist in functions/types/entities.ts').toBeTruthy();

    const mappedTables = [...tableRowMap.keys()].sort();
    expect(mappedTables).toEqual(migrated.baseTables);

    const driftReport = [];
    for (const table of migrated.baseTables) {
      const interfaceName = tableRowMap.get(table);
      const fields = interfaces.get(interfaceName);
      if (!fields) {
        driftReport.push(`Table "${table}" maps to missing interface "${interfaceName}"`);
        continue;
      }

      const dbCols = migrated.columnsByTable[table];
      const dbColNames = dbCols.map((c) => c.name);
      const tsFieldNames = [...fields.keys()];

      const missingInTs = dbColNames.filter((c) => !fields.has(c));
      const extraInTs = tsFieldNames.filter((f) => !dbColNames.includes(f));
      if (missingInTs.length > 0) {
        driftReport.push(`${table} (${interfaceName}): missing TS columns [${missingInTs.join(', ')}]`);
      }
      if (extraInTs.length > 0) {
        driftReport.push(`${table} (${interfaceName}): extra TS columns [${extraInTs.join(', ')}]`);
      }

      for (const col of dbCols) {
        const tsField = fields.get(col.name);
        if (!tsField) continue;
        if (tsField.optional) {
          driftReport.push(
            `${table}.${col.name} (${interfaceName}): Row interface fields must not be optional (?)`
          );
        }
        const dbNullable = col.notnull === 0 && col.pk === 0;
        if (dbNullable !== tsField.nullable) {
          driftReport.push(
            `${table}.${col.name} (${interfaceName}): nullability drift (DB nullable=${dbNullable}, TS="${tsField.typeText}")`
          );
        }
      }
    }

    migratedDb.close();
    expect(driftReport, `entities.ts schema drift:\n${driftReport.join('\n')}`).toEqual([]);
  });

  it('forbids legacy .sql files under scripts/migrations/', () => {
    const entries = fs.existsSync(LEGACY_MIGRATIONS_DIR)
      ? fs.readdirSync(LEGACY_MIGRATIONS_DIR)
      : [];
    const sqlFiles = entries.filter((name) => name.endsWith('.sql'));
    expect(sqlFiles, `Legacy .sql files found in scripts/migrations/: ${sqlFiles.join(', ')}`).toEqual(
      []
    );
  });

  it('enforces migration safety rules for all new migrations (> 0106)', () => {
    const db = buildMigratedDatabase();
    const schemaRows = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL")
      .all();

    // 收集所有被 ON DELETE CASCADE/SET NULL/RESTRICT 引用的父表
    const protectedParentTables = new Set();
    const fkPattern =
      /REFERENCES\s+"?([A-Za-z0-9_]+)"?\s*\([^)]+\)\s+ON\s+DELETE\s+(?:CASCADE|SET\s+NULL|RESTRICT)/gi;
    for (const row of schemaRows) {
      for (const match of String(row.sql || '').matchAll(fkPattern)) {
        protectedParentTables.add(match[1].toLowerCase());
      }
    }
    db.close();

    const offenders = [];
    for (const file of listMigrationFiles()) {
      const prefix = parseMigrationPrefix(file);
      if (prefix <= 106) continue;

      const rawSql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      const cleanSql = stripSqlComments(rawSql);

      // 红线 1：严禁对被外键级联/限制引用的父表做 DROP TABLE 重建
      for (const dropMatch of cleanSql.matchAll(
        /DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?"?([A-Za-z0-9_]+)"?/gi
      )) {
        const droppedTable = dropMatch[1].toLowerCase();
        if (protectedParentTables.has(droppedTable)) {
          offenders.push(
            `${file}: forbidden DROP TABLE on FK-referenced parent table "${droppedTable}"`
          );
        }
      }

      // 红线 2：含 CREATE TRIGGER 的迁移严禁混入非幂等 DDL 或非幂等 FTS5 INSERT..SELECT
      if (/CREATE\s+TRIGGER\b/i.test(cleanSql)) {
        if (/ALTER\s+TABLE\s+[^\n;]+\s+ADD\s+COLUMN\b/i.test(cleanSql)) {
          offenders.push(`${file}: mixes CREATE TRIGGER with non-idempotent ALTER TABLE ADD COLUMN`);
        }
        if (/CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS\b)/i.test(cleanSql)) {
          offenders.push(`${file}: mixes CREATE TRIGGER with non-idempotent CREATE TABLE`);
        }
        if (/INSERT\s+INTO\s+"?[A-Za-z0-9_]+_fts"?\s*\([^)]*\)\s*SELECT\b/i.test(cleanSql)) {
          offenders.push(
            `${file}: mixes CREATE TRIGGER with non-idempotent FTS5 INSERT..SELECT (use VALUES('rebuild'))`
          );
        }
      }
    }

    expect(offenders, `Migration safety guard offenders:\n${offenders.join('\n')}`).toEqual([]);
  });
});
