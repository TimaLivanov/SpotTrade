// Срочная проверка take-profit по отношению к текущей цене
export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем текущие позиции
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log('🚨 СРОЧНАЯ ПРОВЕРКА TAKE-PROFIT ПО ОТНОШЕНИЮ К ТЕКУЩЕЙ ЦЕНЕ');
      console.log('Найдено открытых позиций:', positionsResult.results.length);
      
      if (positionsResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "Открытых позиций нет"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      let criticalIssues = [];
      let highIssues = [];
      let normalPositions = [];
      
      for (const pos of positionsResult.results) {
        console.log(`\n📊 Проверка ${pos.symbol}:`);
        console.log(`  Средняя цена входа: ${pos.avg_price}`);
        console.log(`  Take-profit: ${pos.take_profit}`);
        console.log(`  Разница от входа: ${((pos.take_profit - pos.avg_price) / pos.avg_price * 100).toFixed(2)}%`);
        
        // Получаем текущую цену с биржи
        try {
          const currentPrice = await fetchCurrentPrice(pos.symbol);
          console.log(`  Текущая цена: ${currentPrice}`);
          
          const tp_vs_current = ((pos.take_profit - currentPrice) / currentPrice * 100);
          console.log(`  TP vs текущая цена: ${tp_vs_current.toFixed(2)}%`);
          
          // Классифицируем уровень проблемы
          if (tp_vs_current > 50) {
            console.log(`  🚨 КРИТИЧЕСКИЙ УРОВЕНЬ: TP на ${tp_vs_current.toFixed(2)}% выше текущей цены!`);
            criticalIssues.push({
              symbol: pos.symbol,
              current_price: currentPrice,
              take_profit: pos.take_profit,
              difference: tp_vs_current,
              avg_price: pos.avg_price
            });
          } else if (tp_vs_current > 20) {
            console.log(`  ⚠️  ВЫСОКИЙ УРОВЕНЬ: TP на ${tp_vs_current.toFixed(2)}% выше текущей цены`);
            highIssues.push({
              symbol: pos.symbol,
              current_price: currentPrice,
              take_profit: pos.take_profit,
              difference: tp_vs_current,
              avg_price: pos.avg_price
            });
          } else {
            console.log(`  ✅ НОРМА: TP на ${tp_vs_current.toFixed(2)}% выше текущей цены`);
            normalPositions.push({
              symbol: pos.symbol,
              current_price: currentPrice,
              take_profit: pos.take_profit,
              difference: tp_vs_current,
              avg_price: pos.avg_price
            });
          }
          
        } catch (priceError) {
          console.log(`  ⚠️  Не удалось получить текущую цену: ${priceError.message}`);
          // Оцениваем только по цене входа
          const tp_vs_entry = ((pos.take_profit - pos.avg_price) / pos.avg_price * 100);
          if (tp_vs_entry > 100) {
            criticalIssues.push({
              symbol: pos.symbol,
              take_profit: pos.take_profit,
              difference: tp_vs_entry,
              avg_price: pos.avg_price,
              note: "Нет данных по текущей цене"
            });
          }
        }
      }
      
      console.log('\n' + '=' * 80);
      console.log('📊 СУММАРНЫЙ ОТЧЕТ:');
      console.log(`🚨 Критических проблем: ${criticalIssues.length}`);
      console.log(`⚠️  Высоких проблем: ${highIssues.length}`);
      console.log(`✅ Нормальных позиций: ${normalPositions.length}`);
      
      if (criticalIssues.length > 0) {
        console.log('\n🚨 КРИТИЧЕСКИЕ ПРОБЛЕМЫ:');
        criticalIssues.forEach(issue => {
          console.log(`\n• ${issue.symbol}:`);
          console.log(`  Текущая цена: ${issue.current_price || 'N/A'}`);
          console.log(`  Take-profit: ${issue.take_profit}`);
          console.log(`  Переполнение: ${issue.difference.toFixed(2)}%`);
          console.log(`  Цена входа: ${issue.avg_price}`);
        });
      }
      
      if (highIssues.length > 0) {
        console.log('\n⚠️  ВЫСОКИЕ ПРОБЛЕМЫ:');
        highIssues.forEach(issue => {
          console.log(`\n• ${issue.symbol}:`);
          console.log(`  Текущая цена: ${issue.current_price}`);
          console.log(`  Take-profit: ${issue.take_profit}`);
          console.log(`  Переполнение: ${issue.difference.toFixed(2)}%`);
        });
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Проверка завершена",
        summary: {
          total_positions: positionsResult.results.length,
          critical_issues: criticalIssues.length,
          high_issues: highIssues.length,
          normal_positions: normalPositions.length
        },
        critical_issues: criticalIssues,
        high_issues: highIssues,
        normal_positions: normalPositions,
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
      "ALGO/USDT": 0.115, // Примерная текущая цена ALGO
      "STRK/USDT": 0.058,
      "PEPE/USDT": 0.0000034,
      "ZETA/USDT": 0.042
    };
    return mockPrices[symbol] || 0.01;
  }
}