-- v23: GLM as final decision maker, request/token accounting, controversial
-- signal second-opinion reviews and bot trash (archived_at).

ALTER TABLE bots ADD COLUMN archived_at DATETIME;

ALTER TABLE bot_analyses ADD COLUMN provider TEXT;
ALTER TABLE bot_analyses ADD COLUMN prompt_tokens INTEGER DEFAULT 0;
ALTER TABLE bot_analyses ADD COLUMN completion_tokens INTEGER DEFAULT 0;
ALTER TABLE bot_analyses ADD COLUMN cost_rub REAL DEFAULT 0;
ALTER TABLE bot_analyses ADD COLUMN forced INTEGER DEFAULT 0;

ALTER TABLE strategy_improvements ADD COLUMN provider TEXT;
ALTER TABLE strategy_improvements ADD COLUMN proposal_json TEXT;

CREATE TABLE IF NOT EXISTS glm_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  purpose TEXT NOT NULL,
  bot_id INTEGER,
  provider TEXT NOT NULL DEFAULT 'routerai',
  model TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_rub REAL NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_glm_calls_created ON glm_calls(created_at);

CREATE TABLE IF NOT EXISTS glm_signal_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signal_id INTEGER NOT NULL UNIQUE,
  bot_id INTEGER,
  strategy_id INTEGER,
  symbol TEXT NOT NULL,
  kind TEXT NOT NULL,
  groq_action TEXT,
  groq_reason TEXT,
  technical_confidence REAL,
  entry REAL,
  stop_loss REAL,
  take_profit REAL,
  features TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  glm_action TEXT,
  glm_confidence REAL,
  glm_reason TEXT,
  price_at_review REAL,
  price_1h REAL,
  price_4h REAL,
  price_24h REAL,
  move_1h_pct REAL,
  move_4h_pct REAL,
  move_24h_pct REAL,
  max_24h_pct REAL,
  min_24h_pct REAL,
  outcome TEXT,
  outcome_note TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  reviewed_at DATETIME,
  evaluated_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_glm_signal_reviews_created ON glm_signal_reviews(created_at);
CREATE INDEX IF NOT EXISTS idx_glm_signal_reviews_pending ON glm_signal_reviews(status, evaluated_at);
