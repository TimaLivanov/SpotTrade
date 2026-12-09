// Применение новой системы take-profit на основе технического и фундаментального анализа
import { calculateTechnicalTarget } from "./worker/enhanced_exits.js";

export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем все открытые позиции
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit, trailing_stop FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log("Применение новой системы take-profit на основе технического и фундаментального анализа...");
      console.log("Найдено открытых позиций:", positionsResult.results.length);
      
      if (positionsResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "Открытых позиций нет"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      let updatedCount = 0;
      let changes = [];
      
      for (const pos of positionsResult.results) {
        console.log(`\n📊 Обработка ${pos.symbol}:`);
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
          
          console.log(`  Новый TP: ${newTarget.toFixed(6)}`);
          console.log(`  Новый SL: ${newStop.toFixed(6)}`);
          console.log(`  Соотношение: ${((newTarget - pos.avg_price) / (pos.avg_price - newStop)).toFixed(2)}:1`);
          
          // Сравниваем с текущими
          const currentRatio = (pos.take_profit - pos.avg_price) / (pos.avg_price - pos.stop_loss);
          const newRatio = (newTarget - pos.avg_price) / (pos.avg_price - newStop);
          const tpChangePercent = ((newTarget - pos.take_profit) / pos.take_profit * 100);
          const slChangePercent = ((newStop - pos.stop_loss) / pos.stop_loss * 100);
          
          console.log(`  Текущее соотношение: ${currentRatio.toFixed(2)}:1`);
          console.log(`  Новое соотношение: ${newRatio.toFixed(2)}:1`);
          console.log(`  Изменение TP: ${tpChangePercent.toFixed(2)}%`);
          console.log(`  Изменение SL: ${slChangePercent.toFixed(2)}%`);
          console.log(`  Обоснование:\n${result.reasoning}`);
          
          // Обновляем только если есть значительное изменение
          if (Math.abs(tpChangePercent) > 1 || Math.abs(slChangePercent) > 1) { // Более 1% изменение
            // Обновляем и TP, и SL
            await env.DB.prepare(
              "UPDATE positions SET take_profit = ?, stop_loss = ? WHERE id = ?"
            ).bind(newTarget, newStop, pos.id).run();
            
            updatedCount++;
            changes.push({
              symbol: pos.symbol,
              old_tp: pos.take_profit,
              new_tp: newTarget,
              old_sl: pos.stop_loss,
              new_sl: newStop,
              old_ratio: currentRatio,
              new_ratio: newRatio,
              tp_change_percent: tpChangePercent,
              sl_change_percent: slChangePercent,
              timestamp: new Date().toISOString()
            });
            
            console.log(`  ✅ Take-profit и stop-loss обновлены`);
          } else {
            console.log(`  ⏭️  Изменение незначительное, оставляем текущие`);
          }
          
        } catch (error) {
          console.error(`  ❌ Ошибка при расчете для ${pos.symbol}:`, error);
          // Пропускаем эту позицию
          continue;
        }
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: `Успешно обновлено take-profit и stop-loss для ${updatedCount} позиций`,
        updated_positions: updatedCount,
        total_positions: positionsResult.results.length,
        changes: changes,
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