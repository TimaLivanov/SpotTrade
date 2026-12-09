// Тестовая система для проверки новой системы take-profit на основе технического и фундаментального анализа
import { calculateTechnicalTarget } from "./worker/enhanced_exits.js";

export default {
  async fetch(request, env, ctx) {
    try {
      // Тестируем на наших текущих позициях
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit, trailing_stop FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log("Тестирование новой системы take-profit на основе технического и фундаментального анализа...");
      console.log("Найдено открытых позиций:", positionsResult.results.length);
      
      if (positionsResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "Открытых позиций нет"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      const results = [];
      
      for (const pos of positionsResult.results) {
        console.log(`\n📊 Тестирование для ${pos.symbol}:`);
        console.log(`  Текущий TP: ${pos.take_profit}`);
        console.log(`  Текущий SL: ${pos.stop_loss}`);
        console.log(`  Цена входа: ${pos.avg_price}`);
        
        try {
          // Получаем свечи для технического анализа
          const candles = await fetchCandles(env, "binance", pos.symbol, "4h", 50);
          
          if (!candles || candles.length === 0) {
            console.log(`  ⚠️  Не удалось получить данные для ${pos.symbol}, пропускаем`);
            continue;
          }
          
          // Рассчитываем новые уровни с новой системой
          const result = await calculateTechnicalTarget(
            env,
            pos.symbol,
            pos.avg_price,
            pos.avg_price, // текущая цена (в реальной системе нужно получать актуальную)
            candles,
            {} // конфигурация (в реальной системе нужно передавать реальную конфигурацию)
          );
          
          const newTarget = result.take_profit;
          const newStop = result.stop_loss;
          
          // Рассчитываем соотношения
          const currentRatio = (pos.take_profit - pos.avg_price) / (pos.avg_price - pos.stop_loss);
          const newRatio = (newTarget - pos.avg_price) / (pos.avg_price - newStop);
          
          results.push({
            symbol: pos.symbol,
            old_tp: pos.take_profit,
            new_tp: newTarget,
            old_sl: pos.stop_loss,
            new_sl: newStop,
            old_ratio: currentRatio,
            new_ratio: newRatio,
            tp_change_percent: ((newTarget - pos.take_profit) / pos.take_profit * 100),
            sl_change_percent: ((newStop - pos.stop_loss) / pos.stop_loss * 100),
            reasoning: result.reasoning
          });
          
          console.log(`  Новое соотношение: ${newRatio.toFixed(2)}:1`);
          console.log(`  Новый TP: ${newTarget.toFixed(6)}`);
          console.log(`  Новый SL: ${newStop.toFixed(6)}`);
          console.log(`  Изменение TP: ${((newTarget - pos.take_profit) / pos.take_profit * 100).toFixed(2)}%`);
          console.log(`  Изменение SL: ${((newStop - pos.stop_loss) / pos.stop_loss * 100).toFixed(2)}%`);
          console.log(`  Обоснование:\n${result.reasoning}`);
          
        } catch (error) {
          console.error(`  ❌ Ошибка при расчете для ${pos.symbol}:`, error);
          // Пропускаем эту позицию
          continue;
        }
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Тестирование новой системы завершено",
        results: results,
        timestamp: new Date().toISOString()
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
      
    } catch (error) {
      console.error("Ошибка:", error);
      return new Response(JSON.stringify({
        success: false,
        error: error.message
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }
};

// Вспомогательная функция для получения свечей
async function fetchCandles(env, exchange, symbol, timeframe, limit) {
  try {
    const response = await fetch(`https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${timeframe}&limit=${limit}`);
    const data = await response.json();
    
    const candles = data.map(item => ({
      timestamp: item[0],
      open: parseFloat(item[1]),
      high: parseFloat(item[2]),
      low: parseFloat(item[3]),
      close: parseFloat(item[4]),
      volume: parseFloat(item[5])
    }));
    
    return candles;
  } catch (error) {
    console.error("Ошибка при получении свечей:", error);
    return null;
  }
}