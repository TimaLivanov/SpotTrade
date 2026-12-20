-- v17: per-coin style profiles (B) and style bots' position tag (C).
CREATE TABLE IF NOT EXISTS coin_profiles (
  symbol TEXT PRIMARY KEY,
  style TEXT NOT NULL,            -- trend | impulse | flat | avoid
  reason TEXT,
  metrics TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE positions ADD COLUMN profile_style TEXT;
