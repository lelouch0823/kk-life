-- Migration: 0132_preorder_visual_triage_results.sql
-- Description: 预订单双阶段智能预审 - 阶段二无标实拍图视觉归并结果表（三档 Fail-Closed 置信度分流与人工确认回写留痕）

CREATE TABLE IF NOT EXISTS preorder_visual_triage_results (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  order_line_id TEXT NOT NULL,
  image_file_id TEXT,
  content_hash TEXT NOT NULL DEFAULT '',
  confidence_tier TEXT NOT NULL DEFAULT 'low' CHECK (confidence_tier IN ('high', 'medium', 'low')),
  recommended_action TEXT NOT NULL DEFAULT 'new_sourcing' CHECK (recommended_action IN ('link_history', 'compare_candidates', 'new_sourcing')),
  top_score REAL NOT NULL DEFAULT 0,
  candidates_json TEXT NOT NULL DEFAULT '[]',
  clues_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'linked', 'sourcing_confirmed')),
  trigger_event_id TEXT,
  run_seq INTEGER NOT NULL DEFAULT 1,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  reviewed_by TEXT,
  reviewed_at INTEGER,
  review_note TEXT,
  resolved_product_id TEXT,
  resolved_variant_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (order_id, order_line_id),
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  FOREIGN KEY (image_file_id) REFERENCES files(id) ON DELETE SET NULL,
  FOREIGN KEY (resolved_product_id) REFERENCES products(id) ON DELETE SET NULL,
  FOREIGN KEY (resolved_variant_id) REFERENCES product_variants(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_preorder_visual_triage_order
  ON preorder_visual_triage_results(order_id, status);

CREATE INDEX IF NOT EXISTS idx_preorder_visual_triage_status_created
  ON preorder_visual_triage_results(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_preorder_visual_triage_content_hash
  ON preorder_visual_triage_results(content_hash);

CREATE INDEX IF NOT EXISTS idx_preorder_visual_triage_order_line
  ON preorder_visual_triage_results(order_line_id);
