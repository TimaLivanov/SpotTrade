-- v26: shadow trades on rejected signals (virtual position with SL/TP and PnL)
CREATE TABLE IF NOT EXISTS shadow_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signal_id INTEGER NOT NULL UNIQUE,
  bot_id INTEGER,
  strategy_id INTEGER,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL DEFAULT 'buy',
  entry REAL NOT NULL,
  stop_loss REAL,
  take_profit REAL,
  status TEXT NOT NULL DEFAULT 'open',
  reason TEXT,
  opened_at DATETIME,
  expires_at DATETIME,
  closed_at DATETIME,
  exit_price REAL,
  exit_reason TEXT,
  pnl_pct REAL,
  fee_pct REAL DEFAULT 0.2,
  net_pnl_pct REAL,
  pnl_usdt REAL,
  max_favorable_pct REAL,
  max_adverse_pct REAL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_shadow_trades_status ON shadow_trades(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_shadow_trades_symbol ON shadow_trades(symbol);
CREATE INDEX IF NOT EXISTS idx_shadow_trades_created ON shadow_trades(created_at);
