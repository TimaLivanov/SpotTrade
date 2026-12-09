-- Persistent candle cache shared by every cron invocation.
--
-- The in-memory cache in exchanges.ts dies with each Worker invocation, so every
-- one-minute cycle re-fetched all ~80 symbol/timeframe pairs from OKX and ran
-- straight into its rate limit (50011). A 1h candle only changes once an hour;
-- storing the last fetch in D1 lets cycles reuse it for the TTL window and
-- keeps the venue request count at a handful per cycle instead of dozens.

CREATE TABLE IF NOT EXISTS candle_cache (
  key TEXT PRIMARY KEY,            -- `${SYMBOL}|${timeframe}` (venue-agnostic)
  source TEXT NOT NULL,            -- venue that produced the rows
  candles TEXT NOT NULL,           -- JSON array of Candle, oldest first
  fetched_at INTEGER NOT NULL      -- epoch ms
);

CREATE INDEX IF NOT EXISTS idx_candle_cache_fetched ON candle_cache(fetched_at);
