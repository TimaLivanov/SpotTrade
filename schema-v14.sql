-- Spot Trader v14: automatic strategy improvement and bot switch history.
-- After 10 closed trades with at least 3 losing trades since the bot's last
-- review (and at most once every 24 hours) the engine asks the AI for tunable
-- parameter changes, creates an improved CLONE of the strategy (the original
-- stays untouched) and proposes switching the bot to it. Nothing switches
-- without the user's confirmation. Every switch and rollback is recorded so
-- «Вернуть прежнюю стратегию» is one click and auditable.

CREATE TABLE IF NOT EXISTS strategy_improvements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id INTEGER NOT NULL,
  source_strategy_id INTEGER NOT NULL,
  clone_strategy_id INTEGER,
  analysis_id INTEGER,
  -- running | proposed | switched | reverted | rejected | superseded | no_changes | failed
  status TEXT NOT NULL DEFAULT 'running',
  summary TEXT,
  -- JSON array of { path, label, from, to, reason, trade_ids }
  changes TEXT,
  closed_since INTEGER DEFAULT 0,
  losses_since INTEGER DEFAULT 0,
  note TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  resolved_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_strategy_improvements_bot ON strategy_improvements(bot_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_strategy_improvements_status ON strategy_improvements(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_strategy_improvements_source ON strategy_improvements(source_strategy_id, id DESC);

CREATE TABLE IF NOT EXISTS bot_strategy_switches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id INTEGER NOT NULL,
  from_strategy_id INTEGER,
  to_strategy_id INTEGER NOT NULL,
  improvement_id INTEGER,
  -- auto_improvement | rollback
  source TEXT NOT NULL DEFAULT 'auto_improvement',
  rollback_of INTEGER,
  note TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  reverted_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_bot_strategy_switches_bot ON bot_strategy_switches(bot_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_bot_strategy_switches_improvement ON bot_strategy_switches(improvement_id);
