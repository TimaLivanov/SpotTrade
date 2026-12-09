-- Backtest history: one row per (symbol, timeframe) holding the full bar set
-- the backtest downloaded. Separate from candle_cache (which keeps only the
-- last 300 bars for the live engine) so a 90-day run does not have to page
-- the exchange again every time the user changes a parameter.
CREATE TABLE IF NOT EXISTS backtest_candles (
  key TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  candles TEXT NOT NULL,
  bars INTEGER NOT NULL,
  first_ts INTEGER NOT NULL,
  last_ts INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL
);
