-- Remove the four rejected strategies and everything that belongs to them.
-- Trades and positions are account history: they are detached (bot_id = NULL),
-- the same way the "delete bot" endpoint does it, so the PnL ledger stays intact.

UPDATE trades SET bot_id = NULL WHERE bot_id IN (SELECT id FROM bots WHERE strategy_id IN (4, 5, 6, 7));
UPDATE positions SET bot_id = NULL WHERE bot_id IN (SELECT id FROM bots WHERE strategy_id IN (4, 5, 6, 7));
DELETE FROM signals WHERE bot_id IN (SELECT id FROM bots WHERE strategy_id IN (4, 5, 6, 7)) OR strategy_id IN (4, 5, 6, 7);
DELETE FROM events WHERE bot_id IN (SELECT id FROM bots WHERE strategy_id IN (4, 5, 6, 7));
DELETE FROM bot_analyses WHERE bot_id IN (SELECT id FROM bots WHERE strategy_id IN (4, 5, 6, 7));
DELETE FROM bots WHERE strategy_id IN (4, 5, 6, 7);

DELETE FROM strategy_lessons WHERE strategy_id IN (4, 5, 6, 7);
DELETE FROM strategy_suggestions WHERE strategy_id IN (4, 5, 6, 7);
DELETE FROM strategy_versions WHERE strategy_id IN (4, 5, 6, 7);
DELETE FROM backtest_optimizations WHERE strategy_id IN (4, 5, 6, 7);
DELETE FROM strategies WHERE id IN (4, 5, 6, 7);
