-- Spot Trader v2 schema
-- Adds: encrypted exchange credentials, strategy configs, positions, signals, events, settings.

ALTER TABLE exchanges ADD COLUMN api_key_enc TEXT;
ALTER TABLE exchanges ADD COLUMN api_secret_enc TEXT;
ALTER TABLE exchanges ADD COLUMN passphrase_enc TEXT;
ALTER TABLE exchanges ADD COLUMN balance_quote REAL;
ALTER TABLE exchanges ADD COLUMN last_check TEXT;
ALTER TABLE exchanges ADD COLUMN last_error TEXT;

ALTER TABLE bots ADD COLUMN strategy_id INTEGER;
ALTER TABLE bots ADD COLUMN config TEXT;
ALTER TABLE bots ADD COLUMN chat_id TEXT;
ALTER TABLE bots ADD COLUMN updated_at TEXT;
ALTER TABLE bots ADD COLUMN last_run TEXT;
ALTER TABLE bots ADD COLUMN last_error TEXT;

ALTER TABLE trades ADD COLUMN exchange TEXT;
ALTER TABLE trades ADD COLUMN order_id TEXT;
ALTER TABLE trades ADD COLUMN cost REAL;
ALTER TABLE trades ADD COLUMN fee REAL;
ALTER TABLE trades ADD COLUMN mode TEXT;
ALTER TABLE trades ADD COLUMN pnl REAL;
ALTER TABLE trades ADD COLUMN reason TEXT;
ALTER TABLE trades ADD COLUMN stop_loss REAL;
ALTER TABLE trades ADD COLUMN take_profit REAL;
ALTER TABLE trades ADD COLUMN exchange_account_id INTEGER;
ALTER TABLE trades ADD COLUMN closed_at TEXT;

CREATE TABLE IF NOT EXISTS strategies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'technical',
  description TEXT DEFAULT '',
  is_active INTEGER DEFAULT 1,
  params TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id INTEGER,
  exchange_account_id INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  avg_price REAL NOT NULL DEFAULT 0,
  stop_loss REAL,
  take_profit REAL,
  status TEXT NOT NULL DEFAULT 'open',
  opened_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
-- One position per owner (bot or manual), account and symbol. Two bots on the
-- same account trading the same coin must never merge their positions.
CREATE UNIQUE INDEX IF NOT EXISTS idx_positions_owner_symbol
  ON positions (COALESCE(bot_id, 0), exchange_account_id, symbol);

CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id INTEGER,
  strategy_id INTEGER,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  entry REAL,
  stop_loss REAL,
  take_profit REAL,
  confidence REAL DEFAULT 0,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id INTEGER,
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_trades_created ON trades(created_at);
CREATE INDEX IF NOT EXISTS idx_signals_created ON signals(created_at);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at);
CREATE INDEX IF NOT EXISTS idx_positions_account ON positions(exchange_account_id, symbol);
