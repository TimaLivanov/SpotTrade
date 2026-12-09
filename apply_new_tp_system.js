// Скрипт для применения новой системы тейк-профита к существующим позициям
import { calculateTechnicalTarget } from "./worker/enhanced_exits.js";

export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🚀 Применение новой системы тейк-профита к существующим позициям...");
      
      // Получаем все открытые позиции
      const positionsResult = await env.DB.prepare(
        "SELECT p.id, p.symbol, p.amount, p.avg_price, p.stop_loss, p.take_profit, p.trailing_stop, p.status, p.created_at, b.name as bot_name, s.name as strategy_name, s.kind as strategy_kind FROM positions p LEFT JOIN bots b ON p.bot_id = b.id LEFT JOIN strategies s ON b.strategy_id = s.id WHERE p.status='open' AND p.amount > 0 ORDER BY p.created_at DESC"
      ).all();
      
      console.log(`Найдено открытых позиций: ${positionsResult.results.length}`);
      
      if (positionsResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "Открытых позиций нет",
          updated_positions: 0
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      let updatedCount = 0;
      const results = [];
      
      for (const pos of positionsResult.results) {
        console.log(`\n📊 Обработка позиции ${pos.symbol} (ID: ${pos.id}):`);
        console.log(`  Бот: ${pos.bot_name}`);
        console.log(`  Стратегия: ${pos.strategy_name} (тип: ${pos.strategy_kind})`);
        console.log(`  Цена входа: ${pos.avg_price}`);
        console.log(`  Текущий SL: ${pos.stop_loss || "Не установлен"}`);
        console.log(`  Текущий TP: ${pos.take_profit || "Не установлен"}`);
        
        try {
          // Получаем свечи для технического анализа
          const candles = await fetchCandles(env, "binance", pos.symbol, "4h", 50);
          
          if (!candles || candles.length === 0) {
            console.log(`  ⚠️  Не удалось получить данные для ${pos.symbol}, используем простой расчет`);
            
            // Резервный вариант: простой расчет на основе стоп-лосса
            const risk = pos.avg_price - (pos.stop_loss || pos.avg_price * 0.02);
            const newTarget = pos.avg_price + (risk * 2.5); // 2.5:1 Risk/Reward
            const newStop = pos.stop_loss || pos.avg_price * 0.98;
            
            // Обновляем позицию
            await env.DB.prepare(
              "UPDATE positions SET take_profit = ?, stop_loss = ? WHERE id = ?"
            ).bind(newTarget, newStop, pos.id).run();
            
            updatedCount++;
            results.push({
              symbol: pos.symbol,
              id: pos.id,
              bot_name: pos.bot_name,
              strategy_kind: pos.strategy_kind,
              new_tp: newTarget,
              new_sl: newStop,
              method: "simple_calculation",
              reasoning: "Не удалось получить данные для технического анализа, использован простой расчет"
            });
            
            console.log(`  ✅ Установлены TP: ${newTarget}, SL: ${newStop}`);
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
          
          console.log(`  🎯 Новый TP: ${newTarget}`);
          console.log(`  🛑 Новый SL: ${newStop}`);
          console.log(`  ⚖️  Соотношение: ${((newTarget - pos.avg_price) / (pos.avg_price - newStop)).toFixed(2)}:1`);
          console.log(`  📝 Обоснование:\n${result.reasoning}`);
          
          // Обновляем позицию
          await env.DB.prepare(
            "UPDATE positions SET take_profit = ?, stop_loss = ? WHERE id = ?"
          ).bind(newTarget, newStop, pos.id).run();
          
          updatedCount++;
          results.push({
            symbol: pos.symbol,
            id: pos.id,
            bot_name: pos.bot_name,
            strategy_kind: pos.strategy_kind,
            old_tp: pos.take_profit,
            old_sl: pos.stop_loss,
            new_tp: newTarget,
            new_sl: newStop,
            ratio: ((newTarget - pos.avg_price) / (pos.avg_price - newStop)).toFixed(2),
            reasoning: result.reasoning
          });
          
          console.log(`  ✅ Позиция обновлена`);
          
        } catch (error) {
          console.error(`  ❌ Ошибка при обработке позиции ${pos.symbol}:`, error);
          
          // Резервный вариант: простой расчет
          const risk = pos.avg_price - (pos.stop_loss || pos.avg_price * 0.02);
          const newTarget = pos.avg_price + (risk * 2.5); // 2.5:1 Risk/Reward
          const newStop = pos.stop_loss || pos.avg_price * 0.98;
          
          // Обновляем позицию
          await env.DB.prepare(
            "UPDATE positions SET take_profit = ?, stop_loss = ? WHERE id = ?"
          ).bind(newTarget, newStop, pos.id).run();
          
          updatedCount++;
          results.push({
            symbol: pos.symbol,
            id: pos.id,
            bot_name: pos.bot_name,
            strategy_kind: pos.strategy_kind,
            new_tp: newTarget,
            new_sl: newStop,
            method: "simple_calculation",
            error: error.message,
            reasoning: "Ошибка при техническом анализе, использован простой расчет"
          });
          
          console.log(`  ⚠️  Установлены уровни через простой расчет: TP ${newTarget}, SL ${newStop}`);
        }
      }
      
      console.log(`\n✅ Обновлено позиций: ${updatedCount}`);
      
      return new Response(JSON.stringify({
        success: true,
        message: `Новая система тейк-профита применена к ${updatedCount} позициям`,
        total_positions: positionsResult.results.length,
        updated_positions: updatedCount,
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