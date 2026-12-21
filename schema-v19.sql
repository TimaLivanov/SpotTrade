-- v19: one open position per coin per exchange account + short-lived symbol lock
-- that makes the cross-bot duplicate guard atomic (before order / AI call).
CREATE UNIQUE INDEX IF NOT EXISTS ux_positions_open_symbol
ON positions(exchange_account_id, symbol)
WHERE status = 'open' AND amount > 0;

CREATE TABLE IF NOT EXISTS symbol_locks (
  exchange_account_id INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  bot_id INTEGER,
  signal_id INTEGER,
  expires_at DATETIME NOT NULL,
  PRIMARY KEY (exchange_account_id, symbol)
);
