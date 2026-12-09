// Скрипт для проверки обновленных позиций с новой системой тейк-профита
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🔍 Проверка обновленных позиций...");
      
      // Получаем все открытые позиции
      const positionsResult = await env.DB.prepare(
        "SELECT p.id, p.symbol, p.amount, p.avg_price, p.stop_loss, p.take_profit, p.trailing_stop, p.status, p.created_at, b.name as bot_name, s.name as strategy_name, s.kind as strategy_kind FROM positions p LEFT JOIN bots b ON p.bot_id = b.id LEFT JOIN strategies s ON b.strategy_id = s.id WHERE p.status='open' AND p.amount > 0 ORDER BY p.created_at DESC"
      ).all();
      
      console.log(`Найдено открытых позиций: ${positionsResult.results.length}`);
      
      if (positionsResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "Открытых позиций нет"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      let positionsWithoutTP = 0;
      let positionsWithClassic = 0;
      let positionsWithAdaptive = 0;
      let totalRiskRewardRatio = 0;
      let countWithRatio = 0;
      
      const results = [];
      
      for (const pos of positionsResult.results) {
        console.log(`\n📊 Позиция ID: ${pos.id}`);
        console.log(`  Монета: ${pos.symbol}`);
        console.log(`  Бот: ${pos.bot_name}`);
        console.log(`  Стратегия: ${pos.strategy_name} (тип: ${pos.strategy_kind})`);
        console.log(`  Кол-во: ${pos.amount}`);
        console.log(`  Цена входа: ${pos.avg_price}`);
        console.log(`  Stop-loss: ${pos.stop_loss || "Не установлен"}`);
        console.log(`  Take-profit: ${pos.take_profit || "Не установлен"}`);
        console.log(`  Trailing-stop: ${pos.trailing_stop || "Не установлен"}`);
        
        // Проверяем, есть ли тейк-профит
        if (!pos.take_profit || pos.take_profit === 0) {
          positionsWithoutTP++;
          console.log(`  ⚠️  Тейк-профит не установлен!`);
        } else {
          // Рассчитываем соотношение риск/прибыль
          const risk = pos.avg_price - pos.stop_loss;
          const reward = pos.take_profit - pos.avg_price;
          const ratio = reward / risk;
          
          totalRiskRewardRatio += ratio;
          countWithRatio++;
          
          console.log(`  ⚖️  Соотношение риск/прибыль: ${ratio.toFixed(2)}:1`);
          
          if (ratio < 2) {
            console.log(`  ⚠️  Соотношение менее 2:1, может быть улучшено`);
          } else if (ratio >= 2 && ratio < 3) {
            console.log(`  ✅ Хорошее соотношение риск/прибыль`);
          } else {
            console.log(`  🚀 Отличное соотношение риск/прибыль`);
          }
        }
        
        // Проверяем тип стратегии
        if (pos.strategy_kind === 'classic') {
          positionsWithClassic++;
          console.log(`  🎯 Классическая стратегия`);
        } else if (pos.strategy_kind === 'adaptive') {
          positionsWithAdaptive++;
          console.log(`  🚀 Экспериментальная стратегия`);
        } else {
          console.log(`  ❌ Неизвестный тип стратегии`);
        }
        
        results.push({
          id: pos.id,
          symbol: pos.symbol,
          bot_name: pos.bot_name,
          strategy_name: pos.strategy_name,
          strategy_kind: pos.strategy_kind,
          amount: pos.amount,
          avg_price: pos.avg_price,
          stop_loss: pos.stop_loss,
          take_profit: pos.take_profit,
          trailing_stop: pos.trailing_stop,
          has_tp: !!pos.take_profit && pos.take_profit > 0,
          risk_reward_ratio: pos.take_profit && pos.stop_loss ? (pos.take_profit - pos.avg_price) / (pos.avg_price - pos.stop_loss) : null,
          created_at: pos.created_at
        });
      }
      
      // Рассчитываем среднее соотношение риск/прибыль
      const avgRiskRewardRatio = countWithRatio > 0 ? totalRiskRewardRatio / countWithRatio : 0;
      
      console.log(`\n📈 Статистика:`);
      console.log(`  - Позиций без тейк-профита: ${positionsWithoutTP}`);
      console.log(`  - Позиций на классической стратегии: ${positionsWithClassic}`);
      console.log(`  - Позиций на экспериментальной стратегии: ${positionsWithAdaptive}`);
      console.log(`  - Среднее соотношение риск/прибыль: ${avgRiskRewardRatio.toFixed(2)}:1`);
      
      // Проверяем качество уровней
      if (avgRiskRewardRatio < 2) {
        console.log(`  ⚠️  Среднее соотношение менее 2:1, возможно, нужно пересмотреть уровни`);
      } else if (avgRiskRewardRatio >= 2 && avgRiskRewardRatio < 3) {
        console.log(`  ✅ Среднее соотношение в хорошем диапазоне`);
      } else {
        console.log(`  🚀 Среднее соотношение отличное`);
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Проверка обновленных позиций завершена",
        total_positions: positionsResult.results.length,
        positions_without_tp: positionsWithoutTP,
        positions_with_classic: positionsWithClassic,
        positions_with_adaptive: positionsWithAdaptive,
        avg_risk_reward_ratio: avgRiskRewardRatio.toFixed(2),
        positions: results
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