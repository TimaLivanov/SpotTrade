// Умная система коррекции take-profit без сомнительных +10% добавок
export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем все открытые позиции
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log("🔧 Умная коррекция take-profit...");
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
      let totalAnalysis = {
        old_average_ratio: 0,
        new_average_ratio: 0,
        analysis: []
      };
      
      for (const pos of positionsResult.results) {
        console.log(`\n📊 Обработка ${pos.symbol}:`);
        console.log(`  Текущий TP: ${pos.take_profit}`);
        console.log(`  Цена входа: ${pos.avg_price}`);
        console.log(`  Stop-loss: ${pos.stop_loss}`);
        
        // Рассчитываем текущие значения
        const risk = pos.avg_price - pos.stop_loss;
        const current_reward = pos.take_profit - pos.avg_price;
        const current_ratio = current_reward / risk;
        
        // 1. Определяем тип монеты и ее характеристики
        const coinType = getCoinType(pos.symbol);
        console.log(`  Тип монеты: ${coinType.description}`);
        
        // 2. Рассчитываем базовое соотношение на основе типа монеты
        let baseRatio = coinType.baseRatio;
        console.log(`  Базовое соотношение: ${baseRatio}:1`);
        
        // 3. Анализируем текущую рыночную ситуацию
        const marketAnalysis = await analyzeMarketConditions(env, pos.symbol);
        console.log(`  Рыночные условия: ${marketAnalysis.regime} (${marketAnalysis.confidence * 100}% уверенности)`);
        
        // 4. Корректируем соотношение на основе рыночных условий
        let adjustedRatio = baseRatio;
        if (marketAnalysis.regime === "bull" && current_ratio < baseRatio) {
          adjustedRatio = baseRatio * 1.1; // +10% только в бычьем рынке и только если текущее соотношение меньше базового
          console.log(`  🚀 Бычий рынок: увеличение до ${adjustedRatio.toFixed(2)}:1`);
        } else if (marketAnalysis.regime === "bear" && current_ratio > baseRatio) {
          adjustedRatio = baseRatio * 0.9; // -10% только в медвежьем рынке и только если текущее соотношение больше базового
          console.log(`  🐻 Медвежий рынок: снижение до ${adjustedRatio.toFixed(2)}:1`);
        } else {
          console.log(`  ➡️  Базовое соотношение без изменений: ${adjustedRatio.toFixed(2)}:1`);
        }
        
        // 5. Применяем ограничения
        const finalRatio = Math.max(coinType.minRatio, Math.min(coinType.maxRatio, adjustedRatio));
        console.log(`  📏 Применены ограничения: ${coinType.minRatio}-${coinType.maxRatio}, итог: ${finalRatio.toFixed(2)}:1`);
        
        // 6. Рассчитываем оптимальный TP
        const optimalTP = pos.avg_price + (risk * finalRatio);
        
        // 7. Сравниваем с текущим и решаем о необходимости обновления
        const difference = Math.abs(optimalTP - pos.take_profit);
        const changePercent = (difference / pos.take_profit * 100);
        
        console.log(`  Текущее соотношение: ${current_ratio.toFixed(2)}:1`);
        console.log(`  Оптимальное соотношение: ${finalRatio.toFixed(2)}:1`);
        console.log(`  Изменение: ${changePercent.toFixed(2)}%`);
        
        // Обновляем только если значительное отличие (> 3%) или если текущий TP нереалистично высок
        if (changePercent > 3 || current_ratio > 5) {
          await env.DB.prepare(
            "UPDATE positions SET take_profit = ? WHERE id = ?"
          ).bind(optimalTP, pos.id).run();
          
          updatedCount++;
          changes.push({
            symbol: pos.symbol,
            old_tp: pos.take_profit,
            new_tp: optimalTP,
            old_ratio: current_ratio,
            new_ratio: finalRatio,
            change_percent: changePercent,
            market_regime: marketAnalysis.regime,
            coin_type: coinType.name,
            reasoning: coinType.description
          });
          
          console.log(`  ✅ Take_profit обновлен`);
        } else {
          console.log(`  ⏭️  Изменение незначительное, оставляем текущий`);
        }
        
        // Добавляем в анализ
        totalAnalysis.analysis.push({
          symbol: pos.symbol,
          old_ratio: current_ratio,
          new_ratio: finalRatio,
          coin_type: coinType.name
        });
      }
      
      // Рассчитываем средние значения
      totalAnalysis.old_average_ratio = totalAnalysis.analysis.reduce((sum, item) => sum + item.old_ratio, 0) / totalAnalysis.analysis.length;
      totalAnalysis.new_average_ratio = totalAnalysis.analysis.reduce((sum, item) => sum + item.new_ratio, 0) / totalAnalysis.analysis.length;
      
      return new Response(JSON.stringify({
        success: true,
        message: `Умная коррекция завершена. Обновлено ${updatedCount} позиций`,
        updated_positions: updatedCount,
        total_positions: positionsResult.results.length,
        changes: changes,
        analysis: totalAnalysis,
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

// Определение типов монет
function getCoinType(symbol) {
  const coinTypes = {
    "PEPE/USDT": {
      name: "Meme Coin",
      description: "Высокая волатильность, низкая стабильность - консервативный подход",
      baseRatio: 2.0,
      minRatio: 1.5,
      maxRatio: 3.0,
      volatility: "high"
    },
    "SHIB/USDT": {
      name: "Meme Coin", 
      description: "Высокая волатильность, низкая стабильность - консервативный подход",
      baseRatio: 2.0,
      minRatio: 1.5,
      maxRatio: 3.0,
      volatility: "high"
    },
    "BTC/USDT": {
      name: "Blue Chip",
      description: "Высокая капитализация, относительно стабильный - умеренный подход",
      baseRatio: 2.5,
      minRatio: 2.0,
      maxRatio: 4.0,
      volatility: "medium"
    },
    "ETH/USDT": {
      name: "Blue Chip",
      description: "Высокая капитализация, относительно стабильный - умеренный подход", 
      baseRatio: 2.5,
      minRatio: 2.0,
      maxRatio: 4.0,
      volatility: "medium"
    },
    "STRK/USDT": {
      name: "Mid Cap",
      description: "Средняя капитализация, умеренная волатильность - сбалансированный подход",
      baseRatio: 2.5,
      minRatio: 2.0,
      maxRatio: 3.5,
      volatility: "medium"
    },
    "ALGO/USDT": {
      name: "Mid Cap",
      description: "Средняя капитализация, умеренная волатильность - сбалансированный подход",
      baseRatio: 2.5,
      minRatio: 2.0,
      maxRatio: 3.5,
      volatility: "medium"
    },
    "ZETA/USDT": {
      name: "Mid Cap",
      description: "Средняя капитализация, умеренная волатильность - сбалансированный подход",
      baseRatio: 2.5,
      minRatio: 2.0,
      maxRatio: 3.5,
      volatility: "medium"
    }
  };
  
  return coinTypes[symbol] || {
    name: "Unknown",
    description: "Стандартные настройки для неизвестной монеты",
    baseRatio: 2.5,
    minRatio: 2.0,
    maxRatio: 3.5,
    volatility: "medium"
  };
}

// Анализ рыночных условий
async function analyzeMarketConditions(env, symbol) {
  try {
    // Упрощенный анализ - в реальной системе здесь будет полный анализ
    // с использованием данных о BTC и фундаментального анализа
    
    // Для тестирования используем случайный режим
    const regimes = ["bull", "bear", "sideways"];
    const randomRegime = regimes[Math.floor(Math.random() * regimes.length)];
    const confidence = 0.6 + Math.random() * 0.3; // 60-90% уверенности
    
    return {
      regime: randomRegime,
      confidence: confidence,
      timestamp: new Date().toISOString()
    };
  } catch (error) {
    return {
      regime: "sideways",
      confidence: 0.7,
      timestamp: new Date().toISOString()
    };
  }
}