// Проверка работы трейлинг стопа
export default {
  async fetch(request, env, ctx) {
    try {
      console.log('🚨 СРОЧНАЯ ПРОВЕРКА ТРЕЙЛИНГ СТОПА');
      
      // Проверяем позиции с трейлинг стопом
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit, trailing_stop, updated_at FROM positions WHERE status='open' AND amount > 0 AND trailing_stop IS NOT NULL"
      ).all();
      
      console.log(`Найдено позиций с трейлинг стопом: ${positionsResult.results.length}`);
      
      if (positionsResult.results.length === 0) {
        console.log('⚠️  Нет позиций с трейлинг стопом');
        return new Response(JSON.stringify({
          success: true,
          message: "Нет позиций с трейлинг стопом",
          positions: []
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      let issues = [];
      let workingPositions = [];
      
      for (const pos of positionsResult.results) {
        console.log(`\n📊 Проверка ${pos.symbol}:`);
        console.log(`  ID: ${pos.id}`);
        console.log(`  Средняя цена: ${pos.avg_price}`);
        console.log(`  Trailing stop: ${pos.trailing_stop}`);
        console.log(`  Stop-loss: ${pos.stop_loss}`);
        console.log(`  Take-profit: ${pos.take_profit}`);
        console.log(`  Обновлен: ${pos.updated_at}`);
        
        // Проверяем, актуален ли trailing stop
        const currentPrice = await fetchCurrentPrice(pos.symbol);
        const tp_vs_current = ((currentPrice - pos.trailing_stop) / pos.trailing_stop * 100);
        
        console.log(`  Текущая цена: ${currentPrice}`);
        console.log(`  Цена vs trailing stop: ${tp_vs_current.toFixed(2)}%`);
        
        // Проверяем, нужно ли обновить trailing stop
        if (currentPrice > pos.avg_price && currentPrice > pos.trailing_stop) {
          // Цена выше входа и выше текущего trailing stop
          const newTrailingStop = currentPrice * 0.98; // 2% ниже текущей цены
          
          if (newTrailingStop > pos.trailing_stop) {
            console.log(`  🚨 ТРЕЙЛИНГ СТОП НУЖНО ОБНОВИТЬ: ${pos.trailing_stop} -> ${newTrailingStop}`);
            
            // Проверяем, было ли обновление recently
            const lastUpdate = new Date(pos.updated_at);
            const now = new Date();
            const hoursSinceUpdate = (now - lastUpdate) / (1000 * 60 * 60);
            
            if (hoursSinceUpdate > 1) { // Обновляем если прошло более часа
              await env.DB.prepare(
                "UPDATE positions SET trailing_stop = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
              ).bind(newTrailingStop, pos.id).run();
              
              console.log(`  ✅ Трейлинг стоп обновлен`);
              
              issues.push({
                symbol: pos.symbol,
                old_trailing: pos.trailing_stop,
                new_trailing: newTrailingStop,
                reason: "Обновление trailing stop по текущей цене"
              });
            } else {
              console.log(`  ⏭️  Трейлинг стоп обновлен недавно, пропускаем`);
            }
          } else {
            console.log(`  ✅ Трейлинг стоп актуален`);
            workingPositions.push({
              symbol: pos.symbol,
              trailing_stop: pos.trailing_stop,
              current_price: currentPrice
            });
          }
        } else {
          console.log(`  ⚠️  Цена ниже входа или trailing stop`);
          workingPositions.push({
            symbol: pos.symbol,
            trailing_stop: pos.trailing_stop,
            current_price: currentPrice
          });
        }
      }
      
      console.log('\n' + '=' * 80);
      console.log('🎯 ОТЧЕТ О ТРЕЙЛИНГ СТОПЕ:');
      console.log(`Всего позиций: ${positionsResult.results.length}`);
      console.log(`Нуждаются в обновлении: ${issues.length}`);
      console.log(`Работают нормально: ${workingPositions.length}`);
      
      if (issues.length > 0) {
        console.log('\n🚨 ПРОБЛЕМЫ С ТРЕЙЛИНГ СТОПОМ:');
        issues.forEach(issue => {
          console.log(`\n• ${issue.symbol}:`);
          console.log(`  Старый trailing stop: ${issue.old_trailing}`);
          console.log(`  Новый trailing stop: ${issue.new_trailing}`);
          console.log(`  Причина: ${issue.reason}`);
        });
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Проверка завершена",
        total_positions: positionsResult.results.length,
        issues_count: issues.length,
        working_count: workingPositions.length,
        issues: issues,
        working_positions: workingPositions,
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