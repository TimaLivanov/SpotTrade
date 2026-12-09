-- v10: AI-guided parameter search over the backtest.
-- One row per optimization session; the client drives the loop step by step and
-- the worker keeps the attempts, the best iteration and the pending proposal.
CREATE TABLE IF NOT EXISTS backtest_optimizations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  strategy_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  settings TEXT NOT NULL,
  attempts TEXT NOT NULL DEFAULT '[]',
  best_iteration INTEGER,
  applied_iteration INTEGER,
  pending TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_backtest_optimizations_strategy ON backtest_optimizations(strategy_id);

-- The four launch strategies lost money over 90 days of history (see the
-- backtest report); they move to drafts until the optimizer or a rewrite
-- makes one of them worth trading again. Bots that reference them refuse to
-- trade while the strategy is inactive.
UPDATE strategies SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE id IN (4, 5, 6, 7);
