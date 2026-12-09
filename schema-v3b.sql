-- Spot Trader v3b: link positions to the buy trade that opened them.
ALTER TABLE positions ADD COLUMN entry_trade_id INTEGER;
