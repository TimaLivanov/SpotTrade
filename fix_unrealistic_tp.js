// Срочное исправление нереалистичных take-profit значений
export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем текущие позиции
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log('🚨 СРОЧНОЕ ИСПРАВЛЕНИЕ НЕРЕАЛИСТИЧНЫХ TAKE-PROFIT ЗНАЧЕНИЙ');
      console.log('Найдено открытых позиций:', positionsResult.results.length);
      
      if (positionsResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "Открытых позиций нет"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      let fixedCount = 0;
      let changes = [];
      
      for (const pos of positionsResult.results) {
        console.log(`\n📊 Обработка ${pos.symbol}:`);
        console.log(`  Текущий TP: ${pos.take_profit}`);
        console.log(`  Цена входа: ${pos.avg_price}`);
        console.log(`  Stop-loss: ${pos.stop_loss}`);
        
        // Получаем текущую цену
        const currentPrice = await fetchCurrentPrice(pos.symbol);
        console.log(`  Текущая цена: ${currentPrice}`);
        
        // Рассчитываем реалистичный take-profit
        const risk = pos.avg_price - pos.stop_loss;
        
        // Определяем тип монеты и реалистичное соотношение
        const coinType = getCoinType(pos.symbol);
        const realisticRatio = coinType.realisticRatio;
        
        // Рассчитываем реалистичный TP
        const realisticTP = pos.avg_price + (risk * realisticRatio);
        
        // Проверяем, является ли текущий TP нереалистичным
        const tp_vs_current = ((pos.take_profit - currentPrice) / currentPrice * 100);
        const realisticTP_vs_current = ((realisticTP - currentPrice) / currentPrice * 100);
        
        console.log(`  Текущий TP vs цена: ${tp_vs_current.toFixed(2)}%`);
        console.log(`  Реалистичный TP: ${realisticTP}`);
        console.log(`  Реалистичный TP vs цена: ${realisticTP_vs_current.toFixed(2)}%`);
        
        // Исправляем только если TP нереалистичен
        if (tp_vs_current > 50) {
          console.log(`  🚨 КРИТИЧЕСКИЙ УРОВЕНЬ: Исправляем TP с ${pos.take_profit} на ${realisticTP}`);
          
          await env.DB.prepare(
            "UPDATE positions SET take_profit = ? WHERE id = ?"
          ).bind(realisticTP, pos.id).run();
          
          fixedCount++;
          changes.push({
            symbol: pos.symbol,
            old_tp: pos.take_profit,
            new_tp: realisticTP,
            old_vs_current: tp_vs_current,
            new_vs_current: realisticTP_vs_current,
            ratio: realisticRatio,
            reasoning: coinType.description
          });
          
          console.log(`  ✅ Take-profit исправлен`);
        } else if (tp_vs_current > 20) {
          console.log(`  ⚠️  ВЫСОКИЙ УРОВЕНЬ: Рассматриваем исправление с ${pos.take_profit} на ${realisticTP}`);
          
          // Для высоких уровней исправляем только если текущий TP значительно выше реалистичного
          if (pos.take_profit > realisticTP * 1.2) {
            await env.DB.prepare(
              "UPDATE positions SET take_profit = ? WHERE id = ?"
            ).bind(realisticTP, pos.id).run();
            
            fixedCount++;
            changes.push({
              symbol: pos.symbol,
              old_tp: pos.take_profit,
              new_tp: realisticTP,
              old_vs_current: tp_vs_current,
              new_vs_current: realisticTP_vs_current,
              ratio: realisticRatio,
              reasoning: coinType.description
            });
            
            console.log(`  ✅ Take-profit исправлен`);
          } else {
            console.log(`  ⏭️  TP в допустимых пределах, оставляем без изменений`);
          }
        } else {
          console.log(`  ✅ TP в норме, оставляем без изменений`);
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
          console.log(`  Соотношение: ${change.ratio}:1`);
          console.log(`  Причина: ${change.reasoning}`);
        });
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: `Срочное исправление завершено. Исправлено ${fixedCount} позиций`,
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

// Определение типов монет и реалистичных соотношений
function getCoinType(symbol) {
  const coinTypes = {
    "PEPE/USDT": {
      name: "Meme Coin",
      description: "Высокая волатильность, консервативный подход",
      realisticRatio: 2.0, // Консервативно для волатильных монет
      minRatio: 1.5,
      maxRatio: 3.0
    },
    "SHIB/USDT": {
      name: "Meme Coin",
      description: "Высокая волатильность, консервативный подход",
      realisticRatio: 2.0,
      minRatio: 1.5,
      maxRatio: 3.0
    },
    "BTC/USDT": {
      name: "Blue Chip",
      description: "Высокая капитализация, умеренный подход",
      realisticRatio: 2.5,
      minRatio: 2.0,
      maxRatio: 4.0
    },
    "ETH/USDT": {
      name: "Blue Chip",
      description: "Высокая капитализация, умеренный подход",
      realisticRatio: 2.5,
      minRatio: 2.0,
      maxRatio: 4.0
    },
    "STRK/USDT": {
      name: "Mid Cap",
      description: "Средняя капитализация, умеренная волатильность",
      realisticRatio: 2.5,
      minRatio: 2.0,
      maxRatio: 3.5
    },
    "ALGO/USDT": {
      name: "Mid Cap",
      description: "Средняя капитализация, умеренная волатильность",
      realisticRatio: 2.5,
      minRatio: 2.0,
      maxRatio: 3.5
    },
    "ZETA/USDT": {
      name: "Mid Cap",
      description: "Средняя капитализация, умеренная волатильность",
      realisticRatio: 2.5,
      minRatio: 2.0,
      maxRatio: 3.5
    }
  };
  
  return coinTypes[symbol] || {
    name: "Unknown",
    description: "Стандартные настройки",
    realisticRatio: 2.5,
    minRatio: 2.0,
    maxRatio: 3.5
  };
}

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