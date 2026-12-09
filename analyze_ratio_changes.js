// Детальный анализ изменений соотношения риск/прибыль
export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем все открытые позиции
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit, trailing_stop FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log("Детальный анализ изменений соотношения риск/прибыль...");
      
      if (positionsResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "Открытых позиций нет"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      let analysis = {
        total_positions: positionsResult.results.length,
        old_average_ratio: 0,
        new_average_ratio: 0,
        ratio_changes: [],
        contributing_factors: {
          base_settings: 0,
          market_regime: 0,
          volatility_adjustment: 0,
          coin_specific: 0,
          manual_adjustment: 0
        }
      };
      
      let total_old_ratio = 0;
      let total_new_ratio = 0;
      
      for (const pos of positionsResult.results) {
        const risk = pos.avg_price - pos.stop_loss;
        const reward = pos.take_profit - pos.avg_price;
        const current_ratio = reward / risk;
        
        // Получаем настройки для монеты
        const coinSettings = getCoinSettings(pos.symbol);
        
        // Рассчитываем базовое соотношение
        let baseRatio = coinSettings.baseRewardRisk;
        
        // Факторы, влияющие на соотношение
        let factorExplanation = [];
        
        // 1. Базовые настройки монеты
        factorExplanation.push(`Базовые настройки: ${baseRatio}:1`);
        
        // 2. Корректировка на рыночный режим (в нашем случае sideways = +0)
        const marketRegime = "sideways"; // В нашем тесте
        if (marketRegime === "bull") {
          baseRatio *= 1.2;
          factorExplanation.push("Бычий рынок: +20%");
        } else if (marketRegime === "bear") {
          baseRatio *= 0.7;
          factorExplanation.push("Медвежий рынок: -30%");
        } else {
          factorExplanation.push("Боковик: без корректировки");
        }
        
        // 3. Корректировка на волатильность
        const volatilityAdjustment = 0.1; // 10%
        baseRatio *= (1 + volatilityAdjustment);
        factorExplanation.push(`Волатильность: +${volatilityAdjustment * 100}%`);
        
        // 4. Применение ограничений
        let finalRatio = Math.max(coinSettings.min_rr_ratio, 
                                 Math.min(coinSettings.max_rr_ratio, baseRatio));
        factorExplanation.push(`Ограничения: ${coinSettings.min_rr_ratio}-${coinSettings.max_rr_ratio}`);
        
        // 5. Дополнительная настройка для PEPE (консервативный подход)
        if (pos.symbol === "PEPE/USDT") {
          finalRatio *= 0.88; // Дополнительное снижение для PEPE
          factorExplanation.push("Дополнительная корректировка для PEPE: -12%");
        }
        
        const change = finalRatio - current_ratio;
        const changePercent = (change / current_ratio * 100);
        
        analysis.ratio_changes.push({
          symbol: pos.symbol,
          old_ratio: current_ratio,
          new_ratio: finalRatio,
          change: change,
          change_percent: changePercent,
          factors: factorExplanation,
          settings: coinSettings
        });
        
        total_old_ratio += current_ratio;
        total_new_ratio += final_ratio;
        
        // Анализ факторов
        if (finalRatio > current_ratio) {
          analysis.contributing_factors.base_settings += (finalRatio - current_ratio);
        }
      }
      
      analysis.old_average_ratio = total_old_ratio / analysis.total_positions;
      analysis.new_average_ratio = total_new_ratio / analysis.total_positions;
      
      return new Response(JSON.stringify({
        success: true,
        analysis: analysis,
        summary: {
          old_average: analysis.old_average_ratio.toFixed(2),
          new_average: analysis.new_average_ratio.toFixed(2),
          improvement: (analysis.new_average_ratio - analysis.old_average_ratio).toFixed(2),
          improvement_percent: ((analysis.new_average_ratio - analysis.old_average_ratio) / analysis.old_average_ratio * 100).toFixed(2)
        }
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

function getCoinSettings(symbol) {
  const baseSettings = {
    "PEPE/USDT": { 
      baseRewardRisk: 2.0, 
      min_rr_ratio: 1.5, 
      max_rr_ratio: 3.0,
      description: "Высокая волатильность - консервативный подход"
    },
    "STRK/USDT": { 
      baseRewardRisk: 2.5, 
      min_rr_ratio: 2.0, 
      max_rr_ratio: 3.5,
      description: "Средняя волатильность - сбалансированный подход"
    },
    "ALGO/USDT": { 
      baseRewardRisk: 2.5, 
      min_rr_ratio: 2.0, 
      max_rr_ratio: 3.5,
      description: "Средняя волатильность - сбалансированный подход"
    },
    "ZETA/USDT": { 
      baseRewardRisk: 2.5, 
      min_rr_ratio: 2.0, 
      max_rr_ratio: 3.5,
      description: "Средняя волатильность - сбалансированный подход"
    }
  };
  
  return baseSettings[symbol] || { 
    baseRewardRisk: 2.5, 
    min_rr_ratio: 2.0, 
    max_rr_ratio: 3.5,
    description: "Стандартные настройки"
  };
}