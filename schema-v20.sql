-- v20: actual entry fee (%) stored on the position so the adaptive breakeven
-- stop uses the real commission instead of a hardcoded cost model.
ALTER TABLE positions ADD COLUMN entry_fee_pct REAL;
