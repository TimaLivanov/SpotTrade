// Тестовая система для проверки новой системы тейк-профита на исторических данных
// Позволяет оценить, как новая система работала бы в прошлом
import { calculateTechnicalTarget } from "./worker/enhanced_exits.js";

export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем параметры из запроса
      const url = new URL(request.url);
      const symbol = url.searchParams.get('symbol') || 'BTC/USDT';
      const timeframe = url.searchParams.get('timeframe') || '4h';
      const limit = parseInt(url.searchParams.get('limit') || '100');
      
      console.log(`🔍 Тест новой системы для ${symbol} на ${timeframe} таймфрейме...`);
      
      // Получаем исторические данные
      const candles = await fetchCandles(env, "binance", symbol, timeframe, limit);
      
      if (!candles || candles.length === 0) {
        return new Response(JSON.stringify({
          success: false,
          error: "Не удалось получить исторические данные"
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      console.log(`📊 Получено ${candles.length} свечей`);
      
      // Тестируем систему на разных участках данных
      const testResults = [];
      const testPoints = Math.min(10, Math.floor(candles.length / 10)); // Тестируем 10 точек
      
      for (let i = 10; i < candles.length - 10; i += Math.floor((candles.length - 20) / testPoints)) {
        const testCandle = candles[i];
        const entryPrice = testCandle.open;
        
        // Получаем данные для анализа до точки входа
        const analysisCandles = candles.slice(0, i);
        
        try {
          // Рассчитываем уровни с новой системой
          const result = await calculateTechnicalTarget(
            env,
            symbol,
            entryPrice,
            entryPrice,
            analysisCandles,
            {}
          );
          
          // Находим реальный исход в истории
          let exitPrice = null;
          let exitReason = null;
          let exitIndex = null;
          
          // Ищем выход по стоп-лоссу или тейк-профиту в следующих свечах
          for (let j = i + 1; j < Math.min(i + 50, candles.length); j++) {
            const futureCandle = candles[j];
            
            // Проверка стоп-лосса
            if (futureCandle.low <= result.stop_loss) {
              exitPrice = Math.min(futureCandle.open, result.stop_loss);
              exitReason = "stop_loss";
              exitIndex = j;
              break;
            }
            
            // Проверка тейк-профита
            if (futureCandle.high >= result.take_profit) {
              exitPrice = Math.max(futureCandle.open, result.take_profit);
              exitReason = "take_profit";
              exitIndex = j;
              break;
            }
          }
          
          // Если выхода не найден, используем последнюю доступную цену
          if (exitPrice === null) {
            const lastCandle = candles[Math.min(i + 50, candles.length - 1)];
            exitPrice = lastCandle.close;
            exitReason = "not_exited";
            exitIndex = Math.min(i + 50, candles.length - 1);
          }
          
          // Рассчитываем результаты
          const pnl = ((exitPrice - entryPrice) / entryPrice) * 100;
          const holdingPeriod = exitIndex - i;
          
          testResults.push({
            entryIndex: i,
            entryPrice: entryPrice,
            entryTime: new Date(testCandle.timestamp).toISOString(),
            stopLoss: result.stop_loss,
            takeProfit: result.take_profit,
            riskRewardRatio: ((result.take_profit - entryPrice) / (entryPrice - result.stop_loss)).toFixed(2),
            exitPrice: exitPrice,
            exitTime: new Date(candles[exitIndex].timestamp).toISOString(),
            exitReason: exitReason,
            holdingPeriod: holdingPeriod,
            pnl: pnl.toFixed(2),
            reasoning: result.reasoning
          });
          
          console.log(`📈 Тест ${testResults.length}: Вход ${entryPrice.toFixed(6)}, Выход ${exitPrice.toFixed(6)}, P&L: ${pnl.toFixed(2)}%`);
          
        } catch (error) {
          console.error(`❌ Ошибка при тестировании точки ${i}:`, error);
        }
      }
      
      // Анализируем результаты
      const successfulExits = testResults.filter(r => r.exitReason !== 'not_exited');
      const profitableTrades = testResults.filter(r => parseFloat(r.pnl) > 0);
      const avgPnl = testResults.reduce((sum, r) => sum + parseFloat(r.pnl), 0) / testResults.length;
      const winRate = (profitableTrades.length / testResults.length) * 100;
      
      // Подготовка ответа
      const response = {
        success: true,
        symbol: symbol,
        timeframe: timeframe,
        test_count: testResults.length,
        successful_exits: successfulExits.length,
        avg_pnl: avgPnl.toFixed(2),
        win_rate: winRate.toFixed(2),
        results: testResults,
        summary: {
          message: `Тест завершен. Средняя P&L: ${avgPnl.toFixed(2)}%, Win Rate: ${winRate.toFixed(2)}%`,
          profitable_trades: profitableTrades.length,
          losing_trades: testResults.length - profitableTrades.length,
          not_exited: testResults.length - successfulExits.length
        },
        timestamp: new Date().toISOString()
      };
      
      return new Response(JSON.stringify(response), {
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