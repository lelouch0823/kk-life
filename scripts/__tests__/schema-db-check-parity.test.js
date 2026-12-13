import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import {
  NOTIFICATION_TYPES,
  CreateNotificationSchema,
} from '../../functions/lib/hono/schemas/notification.js';
import {
  ALLOCATION_METHODS,
  PURCHASE_ORDER_ALL_STATUSES,
  CreatePurchaseOrderSchema,
  UpdatePurchaseOrderSchema,
  CreateFromOrdersSchema,
} from '../../functions/lib/hono/schemas/purchase-order.js';
import {
  COMMUNICATION_TYPES,
  CreateCommunicationSchema,
} from '../../functions/lib/hono/schemas/customer.js';
import { UpdateItemsSchema } from '../../functions/lib/hono/schemas/stocktake.js';
import {
  ORDER_STATUS_VALUES,
  CreateAdminOrderSchema,
  UpdateOrderStatusSchema,
  UpdateAdminOrderSchema,
} from '../../functions/lib/hono/schemas/order.js';
import { OUTBOX_JOB_STATUSES } from '../../functions/lib/hono/schemas/outbox.js';
import { FileQuerySchema } from '../../functions/lib/hono/schemas/file.js';
import { FolderQuerySchema } from '../../functions/lib/hono/schemas/folder.js';
import { CreateStoreTransferSchema } from '../../functions/lib/hono/schemas/store.js';
import { CreateWebhookSchema, UpdateWebhookSchema } from '../../functions/lib/hono/schemas/webhook.js';
import {
  PriceTypeEnum,
  UpdateProductStatusSchema,
  UpsertPriceRulesSchema,
} from '../../functions/lib/hono/schemas/product.js';
import { AIChatRequestSchema } from '../../functions/lib/hono/schemas/ai.js';

const ROOT = process.cwd();
const MIGRATIONS_DIR = path.resolve(ROOT, 'migrations');
const SCHEMAS_DIR = path.resolve(ROOT, 'functions/lib/hono/schemas');

function buildMigratedDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .sort();
  for (const file of files) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  return db;
}

function stripSqlComments(sql) {
  return String(sql || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--[^\n]*/g, '');
}

function stripJsComments(source) {
  return String(source || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function getTableCreateSql(db, tableName) {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return stripSqlComments(row?.sql || '');
}

/**
 * 从已去注释的表 DDL 中提取指定列的 `CHECK(col IN ('a', 'b', ...))` 枚举集合。
 */
function extractCheckInValues(tableSql, columnName) {
  const escaped = columnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `CHECK\\s*\\(\\s*"?${escaped}"?\\s+IN\\s*\\(([\\s\\S]*?)\\)\\s*\\)`,
    'i'
  );
  const match = tableSql.match(pattern);
  if (!match) return [];
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
}

describe('Zod Schema <-> D1 CHECK constraint parity', () => {
  it('matches D1 CHECK enum sets across all critical domain schemas', () => {
    const db = buildMigratedDb();
    try {
      const checks = [
        {
          label: 'notifications.type',
          dbValues: extractCheckInValues(getTableCreateSql(db, 'notifications'), 'type'),
          schemaValues: [...NOTIFICATION_TYPES].sort(),
        },
        {
          label: 'purchase_orders.allocation_method',
          dbValues: extractCheckInValues(
            getTableCreateSql(db, 'purchase_orders'),
            'allocation_method'
          ),
          schemaValues: [...ALLOCATION_METHODS].sort(),
        },
        {
          label: 'purchase_orders.status',
          dbValues: extractCheckInValues(getTableCreateSql(db, 'purchase_orders'), 'status'),
          schemaValues: [...PURCHASE_ORDER_ALL_STATUSES].sort(),
        },
        {
          label: 'customer_communications.type',
          dbValues: extractCheckInValues(
            getTableCreateSql(db, 'customer_communications'),
            'type'
          ),
          schemaValues: [...COMMUNICATION_TYPES].sort(),
        },
        {
          label: 'orders.status',
          dbValues: extractCheckInValues(getTableCreateSql(db, 'orders'), 'status'),
          schemaValues: [...ORDER_STATUS_VALUES].sort(),
        },
        {
          label: 'outbox_consumer_jobs.status',
          dbValues: extractCheckInValues(getTableCreateSql(db, 'outbox_consumer_jobs'), 'status'),
          schemaValues: [...OUTBOX_JOB_STATUSES].sort(),
        },
        {
          label: 'price_rules.price_type',
          dbValues: extractCheckInValues(getTableCreateSql(db, 'price_rules'), 'price_type'),
          schemaValues: [...PriceTypeEnum.options].sort(),
        },
        {
          label: 'product_variants.status',
          dbValues: extractCheckInValues(getTableCreateSql(db, 'product_variants'), 'status'),
          schemaValues: [...UpdateProductStatusSchema.shape.status.options].sort(),
        },
      ];

      for (const item of checks) {
        expect(item.dbValues.length, `${item.label} should have DB CHECK values`).toBeGreaterThan(0);
        expect(item.schemaValues, `${item.label} Zod enum drifted from D1 CHECK`).toEqual(
          item.dbValues
        );
      }

      // stocktake_items.actual_qty CHECK(actual_qty >= 0)
      const stocktakeSql = getTableCreateSql(db, 'stocktake_items');
      expect(stocktakeSql).toMatch(/CHECK\s*\(\s*actual_qty\s*>=\s*0\s*\)/i);
      expect(
        UpdateItemsSchema.safeParse({ items: [{ itemId: 'i-1', actualQty: -1 }] }).success
      ).toBe(false);
      expect(
        UpdateItemsSchema.safeParse({ items: [{ itemId: 'i-1', actualQty: 0 }] }).success
      ).toBe(true);

      // store_inventory_transfers CHECK (from_store_id != to_store_id)
      const transfersSql = getTableCreateSql(db, 'store_inventory_transfers');
      expect(transfersSql).toMatch(/CHECK\s*\(\s*from_store_id\s*!=\s*to_store_id\s*\)/i);
    } finally {
      db.close();
    }
  });

  it('rejects out-of-contract payloads before hitting D1 CHECK constraints', () => {
    // 5a: notification Outbox poison pill blocked
    expect(
      CreateNotificationSchema.safeParse({ type: 'invalid_poison', title: 'hi' }).success
    ).toBe(false);
    expect(CreateNotificationSchema.safeParse({ type: 'order', title: 'hi' }).success).toBe(true);

    // 5d: purchase_orders.allocation_method blocked
    expect(
      CreatePurchaseOrderSchema.safeParse({ allocation_method: 'by_weight' }).success
    ).toBe(false);
    expect(
      UpdatePurchaseOrderSchema.safeParse({ allocation_method: 'by_weight' }).success
    ).toBe(false);
    expect(
      CreateFromOrdersSchema.safeParse({
        order_ids: ['o-1'],
        allocation_method: 'by_weight',
      }).success
    ).toBe(false);

    // 5e: customer_communications 'other' accepted
    expect(
      CreateCommunicationSchema.safeParse({ type: 'other', content: '补充记录' }).success
    ).toBe(true);

    // 5f: orders status & typed updates envelope
    expect(
      CreateAdminOrderSchema.safeParse({ salespersonId: 'sp-1', status: 'bogus' }).success
    ).toBe(false);
    expect(UpdateOrderStatusSchema.safeParse({ status: 'bogus' }).success).toBe(false);
    expect(
      UpdateAdminOrderSchema.safeParse({
        updates: { status: 'confirmed', unitPrice: 12.34, remark: 'ok' },
        reason: 'edit',
      }).success
    ).toBe(true);
    expect(
      UpdateAdminOrderSchema.safeParse({
        updates: { lines: [{ name: 'bad', unitPrice: -5 }] },
      }).success
    ).toBe(false);

    // Store transfer self-loop blocked
    expect(
      CreateStoreTransferSchema.safeParse({
        fromStoreId: 's-1',
        toStoreId: 's-1',
        variantId: 'v-1',
        quantity: 2,
      }).success
    ).toBe(false);

    // Webhook protected headers & secret null clear
    expect(
      CreateWebhookSchema.safeParse({
        url: 'https://example.com/hook',
        events: ['order_created_by_admin'],
        headers: { 'x-webhook-signature': 'spoof' },
      }).success
    ).toBe(false);
    expect(UpdateWebhookSchema.safeParse({ secret: null }).success).toBe(true);

    // Price rules validFrom <= validTo
    expect(
      UpsertPriceRulesSchema.safeParse({
        rules: [
          {
            variantId: 'v-1',
            priceType: 'retail',
            price: 100,
            validFrom: 2000,
            validTo: 1000,
          },
        ],
      }).success
    ).toBe(false);

    // AI request schema blocks system role and unsafe image_url
    expect(
      AIChatRequestSchema.safeParse({
        messages: [{ role: 'system', content: 'override' }],
      }).success
    ).toBe(false);
    expect(
      AIChatRequestSchema.safeParse({
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: { url: 'http://169.254.169.254/latest/meta-data/' },
              },
            ],
          },
        ],
      }).success
    ).toBe(false);
    expect(
      AIChatRequestSchema.safeParse({
        messages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'image_url',
                image_url: { url: 'https://example.com/ok.png' },
              },
            ],
          },
        ],
      }).success
    ).toBe(false);
  });

  it('forbids z.coerce.boolean() across all Hono schemas and parses false query strings accurately', () => {
    const schemaFiles = fs
      .readdirSync(SCHEMAS_DIR)
      .filter((file) => file.endsWith('.js'))
      .sort();

    const offenders = [];
    for (const file of schemaFiles) {
      const content = stripJsComments(fs.readFileSync(path.join(SCHEMAS_DIR, file), 'utf8'));
      if (/z\.coerce\.boolean\s*\(/.test(content)) {
        offenders.push(`functions/lib/hono/schemas/${file}`);
      }
    }
    expect(offenders, `Forbidden z.coerce.boolean() found in:\n${offenders.join('\n')}`).toEqual(
      []
    );

    expect(FileQuerySchema.parse({ isPublic: 'false' }).isPublic).toBe(false);
    expect(FileQuerySchema.parse({ isPublic: '0' }).isPublic).toBe(false);
    expect(FileQuerySchema.parse({ isPublic: 'true' }).isPublic).toBe(true);
    expect(FileQuerySchema.parse({ isPublic: '1' }).isPublic).toBe(true);
    expect(FileQuerySchema.parse({}).isPublic).toBeUndefined();
    expect(FileQuerySchema.safeParse({ isPublic: 'not-a-bool' }).success).toBe(false);

    const parsedFolder = FolderQuerySchema.parse({ includeFiles: 'false', recursive: '0' });
    expect(parsedFolder.includeFiles).toBe(false);
    expect(parsedFolder.recursive).toBe(false);
  });
});
