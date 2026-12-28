-- v22: autonomous learning loop audit, trial evaluation and lesson impact.
-- AI proposes ideas/changes; deterministic code validates, gates by backtest,
-- runs a trial period and confirms or rolls back with Telegram notifications.
ALTER TABLE strategy_improvements ADD COLUMN gate TEXT;
ALTER TABLE strategy_improvements ADD COLUMN evaluation TEXT;
ALTER TABLE strategy_improvements ADD COLUMN lesson_ids TEXT;
ALTER TABLE strategy_improvements ADD COLUMN trial_started_at DATETIME;
ALTER TABLE strategy_improvements ADD COLUMN trial_until DATETIME;
ALTER TABLE strategy_improvements ADD COLUMN notified_result_at DATETIME;

ALTER TABLE strategy_lessons ADD COLUMN activated_at DATETIME;
ALTER TABLE strategy_lessons ADD COLUMN impact_note TEXT;

ALTER TABLE signals ADD COLUMN lesson_id INTEGER;

CREATE TABLE IF NOT EXISTS learning_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id INTEGER,
  strategy_id INTEGER,
  improvement_id INTEGER,
  switch_id INTEGER,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT,
  details TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_learning_journal_bot ON learning_journal(bot_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_learning_journal_improvement ON learning_journal(improvement_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_signals_lesson ON signals(lesson_id);
