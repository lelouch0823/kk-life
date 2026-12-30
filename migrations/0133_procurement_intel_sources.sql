-- Migration: 0133_procurement_intel_sources.sql
-- Description: 海外买手店动态采购意见卡 - 品牌/商品白名单海外情报关注源配置表（语言标注 en/ja/fr、启用开关与优先级）

CREATE TABLE IF NOT EXISTS procurement_intel_sources (
  id TEXT PRIMARY KEY,
  product_id TEXT REFERENCES products(id) ON DELETE CASCADE,
  brand TEXT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'ja', 'fr')),
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_procurement_intel_sources_enabled_product
  ON procurement_intel_sources(is_enabled, product_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_procurement_intel_sources_brand_enabled
  ON procurement_intel_sources(brand, is_enabled);
