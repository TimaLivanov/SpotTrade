-- Скрипт для установки take-profit для позиций, у которых его нет
-- Запрос на проверку позиций без take-profit
SELECT 
  id,
  symbol,
  amount,
  avg_price,
  stop_loss,
  take_profit,
  CASE 
    WHEN take_profit IS NULL THEN 
      avg_price + (avg_price - stop_loss) * 3  -- 3:1 Risk/Reward
    ELSE 
      take_profit 
  END as calculated_take_profit
FROM positions 
WHERE status = 'open' AND amount > 0 AND take_profit IS NULL;

-- Обновление позиций без take-profit
UPDATE positions 
SET take_profit = avg_price + (avg_price - stop_loss) * 3,
    updated_at = CURRENT_TIMESTAMP
WHERE status = 'open' AND amount > 0 AND take_profit IS NULL;

-- Проверка результата
SELECT COUNT(*) as updated_positions FROM positions 
WHERE status = 'open' AND amount > 0 AND take_profit IS NOT NULL;