-- v18: per-position exit config snapshot, soft-archived strategies, auto-evaluation marker.
ALTER TABLE positions ADD COLUMN exit_config TEXT;
ALTER TABLE strategies ADD COLUMN archived_at DATETIME;
ALTER TABLE bot_strategy_switches ADD COLUMN evaluated_at DATETIME;
