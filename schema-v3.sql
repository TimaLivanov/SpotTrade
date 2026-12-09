-- Spot Trader v3 schema
-- Adds: link between buy/sell trades (entry_trade_id), trade reviews (AI post-mortem).
-- Notification preferences live in `settings` (no schema change needed).

ALTER TABLE trades ADD COLUMN entry_trade_id INTEGER;
ALTER TABLE trades ADD COLUMN entry_fee REAL DEFAULT 0;
ALTER TABLE trades ADD COLUMN net_pnl REAL;

CREATE INDEX IF NOT EXISTS idx_trades_entry ON trades(entry_trade_id);
CREATE INDEX IF NOT EXISTS idx_trades_symbol_side ON trades(symbol, side, created_at);

-- AI post-mortem for a closed round-trip trade (one row per sell trade).
CREATE TABLE IF NOT EXISTS trade_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_id INTEGER NOT NULL UNIQUE,
  symbol TEXT NOT NULL,
  verdict TEXT,
  score INTEGER,
  summary TEXT,
  mistakes TEXT,
  fixes TEXT,
  raw TEXT,
  model TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_trade_reviews_trade ON trade_reviews(trade_id);
