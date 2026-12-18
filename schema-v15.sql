-- v15: Exit by a confirmed support break (worker/level_exit.ts).
-- break_level   — support level frozen at entry (min low of the lookback window).
-- break_below   — consecutive closed 1h bars below the level (persisted counter).
-- break_alerted — 1 once the "break detected" alert went out (for the false-breakout notice).
ALTER TABLE positions ADD COLUMN break_level REAL;
ALTER TABLE positions ADD COLUMN break_below INTEGER NOT NULL DEFAULT 0;
ALTER TABLE positions ADD COLUMN break_alerted INTEGER NOT NULL DEFAULT 0;
