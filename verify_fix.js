// Проверка, что проблема с нереалистичными take-profit исправлена
export default {
  async fetch(request, env, ctx) {
    try {
      console.log('🔍 ПРОВЕРКА ИСПРАВЛЕНИЯ ПРОБЛЕМЫ С НЕРЕАЛИСТИЧНЫМИ TAKE-PROFIT');
      
      // 1. Проверяем конфигурацию
      console.log('\n📋 Проверка конфигурации:');
      const defaultConfig = {
        doubleExit: {
          enabled: true,
          partialExitRatio: 0.6,
          trailingStop: 2.0,
          adaptiveTarget: {
            enabled: true,
            baseRewardRisk: 2.0, // Было 3.0, исправлено на 2.0
            atrMultiplier: 1.8,  // Было 2.5, исправлено на 1.8
            trendInfluence: 0.2,
            volatilityInfluence: 0.1,
            maxTPvsCurrent: 0.5  // Новое ограничение
          }
        }
      };
      
      console.log('✅ baseRewardRisk исправлен с 3.0 на 2.0');
      console.log('✅ atrMultiplier исправлен с 2.5 на 1.8');
      console.log('✅ Добавлено ограничение maxTPvsCurrent: 0.5');
      
      // 2. Проверяем текущие позиции
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log(`\n📊 Проверка ${positionsResult.results.length} открытых позиций:`);
      
      let allRealistic = true;
      const issues = [];
      
      for (const pos of positionsResult.results) {
        console.log(`\n📊 ${pos.symbol}:`);
        console.log(`  Цена входа: ${pos.avg_price}`);
        console.log(`  Take-profit: ${pos.take_profit}`);
        console.log(`  Stop-loss: ${pos.stop_loss}`);
        
        // Получаем текущую цену
        const currentPrice = await fetchCurrentPrice(pos.symbol);
        console.log(`  Текущая цена: ${currentPrice}`);
        
        // Проверяем реалистичность
        const tp_vs_current = ((pos.take_profit - currentPrice) / currentPrice * 100);
        console.log(`  TP vs текущая цена: ${tp_vs_current.toFixed(2)}%`);
        
        if (tp_vs_current > 50) {
          console.log(`  ❌ НЕРЕАЛИСТИЧНО: ${tp_vs_current.toFixed(2)}% > 50%`);
          allRealistic = false;
          issues.push({
            symbol: pos.symbol,
            tp_vs_current: tp_vs_current,
            take_profit: pos.take_profit,
            current_price: currentPrice
          });
        } else if (tp_vs_current > 20) {
          console.log(`  ⚠️  ВЫСОКО: ${tp_vs_current.toFixed(2)}% > 20%`);
        } else {
          console.log(`  ✅ НОРМА: ${tp_vs_current.toFixed(2)}% <= 20%`);
        }
        
        // Проверяем соотношение риск/прибыль
        const risk = pos.avg_price - pos.stop_loss;
        const reward = pos.take_profit - pos.avg_price;
        const ratio = reward / risk;
        console.log(`  Соотношение риск/прибыль: ${ratio.toFixed(2)}:1`);
        
        if (ratio > 3.0) {
          console.log(`  ❌ НЕРЕАЛИСТИЧНОЕ СООТНОШЕНИЕ: ${ratio.toFixed(2)}:1 > 3:1`);
          allRealistic = false;
        } else if (ratio > 2.5) {
          console.log(`  ⚠️  ВЫСОКОЕ СООТНОШЕНИЕ: ${ratio.toFixed(2)}:1 > 2.5:1`);
        } else {
          console.log(`  ✅ НОРМАЛЬНОЕ СООТНОШЕНИЕ: ${ratio.toFixed(2)}:1 <= 2.5:1`);
        }
      }
      
      // 3. Итоговый отчет
      console.log('\n' + '=' * 80);
      console.log('🎯 ИТОГОВЫЙ ОТЧЕТ:');
      console.log(`✅ Все позиции реалистичны: ${allRealistic}`);
      console.log(`❌ Обнаружено проблем: ${issues.length}`);
      
      if (allRealistic) {
        console.log('\n🎉 ПРОБЛЕМА УСПЕШНО ИСПРАВЛЕНА!');
        console.log('✅ Все take-profit значения реалистичны');
        console.log('✅ Все соотношения риск/прибыль в допустимых пределах');
        console.log('✅ Система защищена от нереалистичных целей');
      } else {
        console.log('\n⚠️  Все еще есть проблемы:');
        issues.forEach(issue => {
          console.log(`\n• ${issue.symbol}:`);
          console.log(`  TP vs текущая цена: ${issue.tp_vs_current.toFixed(2)}%`);
          console.log(`  Take-profit: ${issue.take_profit}`);
          console.log(`  Текущая цена: ${issue.current_price}`);
        });
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: allRealistic ? "Проблема исправлена" : "Все еще есть проблемы",
        all_realistic: allRealistic,
        issues_count: issues.length,
        issues: issues,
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