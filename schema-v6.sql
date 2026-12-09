-- Structured AI verdict on every signal. Until now the model's decision lived
-- only inside the free-text `reason` («… | ИИ: hold (60%) — …»), so the Signals
-- page could not filter or sort by it. These columns make the verdict a
-- first-class field; `reason` keeps the human-readable text as before.

ALTER TABLE signals ADD COLUMN ai_action TEXT;
ALTER TABLE signals ADD COLUMN ai_confidence REAL;
ALTER TABLE signals ADD COLUMN ai_reason TEXT;
