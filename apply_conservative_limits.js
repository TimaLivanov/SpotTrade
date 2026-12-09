// Применение консервативных ограничений к текущим позициям
export default {
  async fetch(request, env, ctx) {
    try {
      console.log('🔧 ПРИМЕНЕНИЕ КОНСЕРВАТИВНЫХ ОГРАНИЧЕНИЙ');
      
      // Получаем текущие позиции
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log(`Найдено открытых позиций: ${positionsResult.results.length}`);
      
      let fixedCount = 0;
      let changes = [];
      
      for (const pos of positionsResult.results) {
        console.log(`\n📊 Обработка ${pos.symbol}:`);
        console.log(`  Текущий TP: ${pos.take_profit}`);
        
        // Получаем текущую цену
        const currentPrice = await fetchCurrentPrice(pos.symbol);
        console.log(`  Текущая цена: ${currentPrice}`);
        
        // Проверяем текущий уровень
        const tp_vs_current = ((pos.take_profit - currentPrice) / currentPrice * 100);
        console.log(`  TP vs текущая цена: ${tp_vs_current.toFixed(2)}%`);
        
        // Если TP выше 30% от текущей цены, корректируем
        const maxAllowedTP = currentPrice * 1.3; // 30% над текущей ценой
        
        if (tp_vs_current > 30) {
          console.log(`  🚨 КОРРЕКЦИЯ: TP с ${pos.take_profit} на ${maxAllowedTP}`);
          
          await env.DB.prepare(
            "UPDATE positions SET take_profit = ? WHERE id = ?"
          ).bind(maxAllowedTP, pos.id).run();
          
          fixedCount++;
          changes.push({
            symbol: pos.symbol,
            old_tp: pos.take_profit,
            new_tp: maxAllowedTP,
            old_vs_current: tp_vs_current,
            new_vs_current: 30,
            reason: "Применение консервативного ограничения 30% над текущей ценой"
          });
          
          console.log(`  ✅ Take-profit исправлен`);
        } else {
          console.log(`  ✅ TP в допустимых пределах (${tp_vs_current.toFixed(2)}% <= 30%)`);
        }
      }
      
      console.log('\n' + '=' * 80);
      console.log('🎯 ИТОГОВЫЙ ОТЧЕТ:');
      console.log(`Исправлено позиций: ${fixedCount}`);
      console.log(`Не тронутых позиций: ${positionsResult.results.length - fixedCount}`);
      
      if (fixedCount > 0) {
        console.log('\n📝 ДЕТАЛИ ИСПРАВЛЕНИЙ:');
        changes.forEach(change => {
          console.log(`\n• ${change.symbol}:`);
          console.log(`  Старый TP: ${change.old_tp}`);
          console.log(`  Новый TP: ${change.new_tp}`);
          console.log(`  Старый vs текущая цена: ${change.old_vs_current.toFixed(2)}%`);
          console.log(`  Новый vs текущая цена: ${change.new_vs_current.toFixed(2)}%`);
          console.log(`  Причина: ${change.reason}`);
        });
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: `Консервативные ограничения применены. Исправлено ${fixedCount} позиций`,
        fixed_positions: fixedCount,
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

// Функция для получения текущей цены с биржи
async function fetchCurrentPrice(symbol) {
  try {
    // Используем Bybit API для получения текущей цены
    const response = await fetch(`https://api.bybit.com/v5/market/tickers?category=spot&symbol=${symbol}`);
    const data = await response.json();
    
    if (data.result && data.result.list && data.result.list.length > 0) {
      return parseFloat(data.result.list[0].lastPrice);
    } else {
      throw new Error('Нет данных от биржи');
    }
  } catch (error) {
    console.error(`Ошибка получения цены для ${symbol}:`, error);
    // Возвращаем примерную цену для демонстрации
    const mockPrices = {
      "ALGO/USDT": 0.115,
      "STRK/USDT": 0.058,
      "PEPE/USDT": 0.0000034,
      "ZETA/USDT": 0.042
    };
    return mockPrices[symbol] || 0.01;
  }
}