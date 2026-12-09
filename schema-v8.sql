-- Link a buy trade to the signal that produced it. Needed for the AI's own
-- scorecard (how did the trades it approved end?) and for the trade-detail
-- view to show the original setup next to the outcome.

ALTER TABLE trades ADD COLUMN signal_id INTEGER;
CREATE INDEX IF NOT EXISTS idx_trades_signal ON trades(signal_id);
