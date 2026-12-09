-- Spot Trader v12: AdaptiveTrend trailing stop.
-- The trailing stop ratchets up on every cycle (S_t = max(S_{t-1}, close − α·ATR4h))
-- and is never lowered. stop_loss keeps its meaning: the hard protective stop
-- for the first bars (and the level shown on the chart). take_profit is NULL
-- for adaptive positions: the exit is the trailing stop, there is no fixed target.

ALTER TABLE positions ADD COLUMN trailing_stop REAL;
ALTER TABLE positions ADD COLUMN highest_price REAL;
ALTER TABLE positions ADD COLUMN size_factor REAL DEFAULT 1;
