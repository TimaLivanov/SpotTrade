-- Spot Trader v13: automatic coin selection for bots.
-- Once a day (00:05 UTC, after the daily close) a bot with auto_select = 1
-- re-picks the coins it trades (see worker/autoselect.ts): the most liquid
-- spot pairs ranked by relative strength to BTC over the strategy's strength
-- window, up to auto_select_count coins, with hysteresis and open-position
-- protection. auto_select_at / auto_select_result keep the last review so the
-- UI can show the current composition, when it was picked and what changed.

ALTER TABLE bots ADD COLUMN auto_select INTEGER DEFAULT 0;
ALTER TABLE bots ADD COLUMN auto_select_count INTEGER DEFAULT 20;
ALTER TABLE bots ADD COLUMN auto_select_at TEXT;
ALTER TABLE bots ADD COLUMN auto_select_result TEXT;
