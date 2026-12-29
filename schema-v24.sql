-- v24: GLM budget control (100 RUB/month, 15 RUB/day, 10 RUB reserve),
-- per-purpose daily request caps and retry/truncation accounting.

ALTER TABLE glm_calls ADD COLUMN finish_reason TEXT;
ALTER TABLE glm_calls ADD COLUMN max_tokens INTEGER;
ALTER TABLE glm_calls ADD COLUMN estimated_rub REAL;
