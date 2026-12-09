-- Signal decision trail.
--
-- `reason` used to carry everything at once: the indicator list, then
-- " | ИИ: hold (60%) — …" or the risk-manager verdict. The UI had to show the
-- whole string and could not tell "why the setup looked good" from "why the
-- trade did not happen". These two columns separate the two:
--   decision — why the signal was rejected / executed / left as signal-only
--   trade_id — the trade the signal turned into, when it did.

ALTER TABLE signals ADD COLUMN decision TEXT;
ALTER TABLE signals ADD COLUMN trade_id INTEGER;
