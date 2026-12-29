-- v27: execution journal (limit entry fill rate, take-profit limit fills, fallbacks)
CREATE TABLE IF NOT EXISTS order_executions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id INTEGER,
  exchange_account_id INTEGER,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  purpose TEXT NOT NULL,
  order_type TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  requested_quote REAL,
  filled_quote REAL,
  limit_price REAL,
  fill_price REAL,
  fee REAL,
  order_id TEXT,
  reason TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_order_executions_lookup
  ON order_executions(mode, purpose, order_type, status);
CREATE INDEX IF NOT EXISTS idx_order_executions_symbol
  ON order_executions(symbol, created_at);
