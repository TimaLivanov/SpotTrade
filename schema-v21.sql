-- v21: automatic improvement switches now stop the old bot with the old
-- strategy and start a new bot with the improved clone. Keep both bot ids so
-- switch history, rollback and evaluation know which bot is active.
ALTER TABLE bot_strategy_switches ADD COLUMN from_bot_id INTEGER;
ALTER TABLE bot_strategy_switches ADD COLUMN to_bot_id INTEGER;
