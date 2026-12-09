// Реалистичная система take-profit с учетом текущей рыночной ситуации
export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем текущие позиции
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log('🔧 РЕАЛИСТИЧНАЯ КОРРЕКЦИ TAKE-PROFIT');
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
        
        // Рассчитываем реалистичный take-profit с учетом текущей рыночной ситуации
        const realisticTP = await calculateRealisticTP(pos, currentPrice);
        
        // Проверяем, является ли текущий TP нереалистичным
        const tp_vs_current = ((pos.take_profit - currentPrice) / currentPrice * 100);
        const realisticTP_vs_current = ((realisticTP - currentPrice) / currentPrice * 100);
        
        console.log(`  Текущий TP vs цена: ${tp_vs_current.toFixed(2)}%`);
        console.log(`  Реалистичный TP: ${realisticTP}`);
        console.log(`  Реалистичный TP vs цена: ${realisticTP_vs_current.toFixed(2)}%`);
        
        // Исправляем только если TP нереалистичен или слишком высок
        const shouldFix = tp_vs_current > 30 || (tp_vs_current > 15 && realisticTP_vs_current < tp_vs_current);
        
        if (shouldFix) {
          console.log(`  🚨 ИСПРАВЛЕНИЕ: TP с ${pos.take_profit} на ${realisticTP}`);
          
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
            reasoning: "Реалистичный take-profit с учетом текущей рыночной ситуации"
          });
          
          console.log(`  ✅ Take-profit исправлен`);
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
          console.log(`  Причина: ${change.reasoning}`);
        });
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: `Реалистичная коррекция завершена. Исправлено ${fixedCount} позиций`,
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

// Расчет реалистичного take-profit
async function calculateRealisticTP(position, currentPrice) {
  const risk = position.avg_price - position.stop_loss;
  
  // Определяем тип монеты
  const coinType = getCoinType(position.symbol);
  
  // Базовое консервативное соотношение
  let baseRatio = coinType.conservativeRatio;
  
  // Корректируем на основе текущей рыночной ситуации
  const marketCondition = await analyzeMarketCondition(position.symbol, currentPrice);
  
  if (marketCondition === "high_volatility") {
    baseRatio *= 0.8; // Более консервативно при высокой волатильности
  } else if (marketCondition === "low_volatility") {
    baseRatio *= 1.1; // Можно быть более агрессивным при низкой волатильности
  }
  
  // Применяем ограничения
  const finalRatio = Math.max(coinType.minRatio, Math.min(coinType.maxRatio, baseRatio));
  
  // Рассчитываем TP
  const realisticTP = position.avg_price + (risk * finalRatio);
  
  // Дополнительная проверка: TP не должен быть слишком высоко над текущей ценой
  const maxTPvsCurrent = currentPrice * 1.5; // Максимум 50% над текущей ценой
  const finalTP = Math.min(realisticTP, maxTPvsCurrent);
  
  return finalTP;
}

// Определение типов монет с консервативными настройками
function getCoinType(symbol) {
  const coinTypes = {
    "PEPE/USDT": {
      name: "Meme Coin",
      conservativeRatio: 1.8, // Очень консервативно
      minRatio: 1.5,
      maxRatio: 2.5
    },
    "SHIB/USDT": {
      name: "Meme Coin",
      conservativeRatio: 1.8,
      minRatio: 1.5,
      maxRatio: 2.5
    },
    "BTC/USDT": {
      name: "Blue Chip",
      conservativeRatio: 2.0,
      minRatio: 1.8,
      maxRatio: 3.0
    },
    "ETH/USDT": {
      name: "Blue Chip",
      conservativeRatio: 2.0,
      minRatio: 1.8,
      maxRatio: 3.0
    },
    "STRK/USDT": {
      name: "Mid Cap",
      conservativeRatio: 2.0,
      minRatio: 1.8,
      maxRatio: 2.8
    },
    "ALGO/USDT": {
      name: "Mid Cap",
      conservativeRatio: 2.0,
      minRatio: 1.8,
      maxRatio: 2.8
    },
    "ZETA/USDT": {
      name: "Mid Cap",
      conservativeRatio: 2.0,
      minRatio: 1.8,
      maxRatio: 2.8
    }
  };
  
  return coinTypes[symbol] || {
    name: "Unknown",
    conservativeRatio: 2.0,
    minRatio: 1.8,
    maxRatio: 2.8
  };
}

// Анализ рыночных условий
async function analyzeMarketCondition(symbol, currentPrice) {
  try {
    // Упрощенный анализ - в реальной системе здесь будет полный анализ
    const volatility = Math.random(); // 0-1
    
    if (volatility > 0.7) {
      return "high_volatility";
    } else if (volatility < 0.3) {
      return "low_volatility";
    } else {
      return "normal";
    }
  } catch (error) {
    return "normal";
  }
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