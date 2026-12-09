-- Spot Trader v4: strategy memory.
-- Lessons the AI learned from losing trades, parameter suggestions awaiting the
-- user's decision, a full version history of every strategy (for rollback) and
-- the raw bot analyses that produced the lessons.

CREATE TABLE IF NOT EXISTS strategy_lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- A lesson belongs to a strategy (shared by every bot using it) or, for bots
  -- that run on their own config, to a single bot. Exactly one is set.
  strategy_id INTEGER,
  bot_id INTEGER,
  text TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'ai_review',      -- ai_review | manual
  status TEXT NOT NULL DEFAULT 'proposed',       -- proposed | active | disabled
  evidence TEXT,                                  -- JSON: { trade_ids: number[], note?: string }
  analysis_id INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_strategy_lessons_strategy ON strategy_lessons(strategy_id, status);
CREATE INDEX IF NOT EXISTS idx_strategy_lessons_bot ON strategy_lessons(bot_id, status);

CREATE TABLE IF NOT EXISTS strategy_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  strategy_id INTEGER,
  bot_id INTEGER,
  analysis_id INTEGER,
  -- JSON array of { path, from, to, reason, trade_ids } — already validated
  -- against the tunable whitelist and the config at creation time.
  changes TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed',       -- proposed | applied | rejected | superseded
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  resolved_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_strategy_suggestions_strategy ON strategy_suggestions(strategy_id, status);
CREATE INDEX IF NOT EXISTS idx_strategy_suggestions_bot ON strategy_suggestions(bot_id, status);

CREATE TABLE IF NOT EXISTS strategy_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  strategy_id INTEGER NOT NULL,
  params TEXT NOT NULL,
  name TEXT,
  -- create | manual | ai_suggestion | rollback | reset | clone
  source TEXT NOT NULL DEFAULT 'manual',
  note TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_strategy_versions_strategy ON strategy_versions(strategy_id, id DESC);

CREATE TABLE IF NOT EXISTS bot_analyses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id INTEGER NOT NULL,
  strategy_id INTEGER,
  summary TEXT,
  verdict TEXT,
  stats TEXT,            -- JSON
  trades_analyzed TEXT,  -- JSON array of trade ids
  patterns TEXT,         -- JSON
  raw TEXT,
  model TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_bot_analyses_bot ON bot_analyses(bot_id, id DESC);
