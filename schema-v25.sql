-- v25: batch GLM signal review + missed-profit evaluation
ALTER TABLE glm_signal_reviews ADD COLUMN batch_id TEXT;
ALTER TABLE glm_signal_reviews ADD COLUMN missed_profit_pct REAL;
ALTER TABLE glm_signal_reviews ADD COLUMN avoided_loss_pct REAL;
ALTER TABLE glm_signal_reviews ADD COLUMN hypothetical_pnl_pct REAL;
CREATE INDEX IF NOT EXISTS idx_glm_signal_reviews_batch ON glm_signal_reviews(batch_id);
