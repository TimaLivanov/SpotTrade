// Скрипт для проверки текущих открытых позиций
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🔍 Проверка текущих открытых позиций...");
      
      // Получаем все открытые позиции
      const positionsResult = await env.DB.prepare(
        "SELECT p.id, p.symbol, p.amount, p.avg_price, p.stop_loss, p.take_profit, p.trailing_stop, p.status, p.created_at, b.name as bot_name, s.name as strategy_name, s.kind as strategy_kind FROM positions p LEFT JOIN bots b ON p.bot_id = b.id LEFT JOIN strategies s ON b.strategy_id = s.id WHERE p.status='open' AND p.amount > 0 ORDER BY p.created_at DESC"
      ).all();
      
      console.log(`Найдено открытых позиций: ${positionsResult.results.length}`);
      
      if (positionsResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "Открытых позиций нет",
          positions: []
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      const results = [];
      let positionsWithoutTP = 0;
      let positionsWithClassic = 0;
      let positionsWithAdaptive = 0;
      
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
        console.log(`  Создана: ${new Date(pos.created_at).toLocaleString()}`);
        
        // Проверяем, есть ли тейк-профит
        if (!pos.take_profit || pos.take_profit === 0) {
          positionsWithoutTP++;
          console.log(`  ⚠️  Тейк-профит не установлен!`);
        }
        
        // Проверяем тип стратегии
        if (pos.strategy_kind === 'classic') {
          positionsWithClassic++;
          console.log(`  🎯 Классическая стратегия`);
        } else if (pos.strategy_kind === 'adaptive') {
          positionsWithAdaptive++;
          console.log(`  🚀 Экспериментальная стратегия (без фильтра BTC)`);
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
          created_at: pos.created_at
        });
      }
      
      console.log(`\n📈 Статистика:`);
      console.log(`  - Позиций без тейк-профита: ${positionsWithoutTP}`);
      console.log(`  - Позиций на классической стратегии: ${positionsWithClassic}`);
      console.log(`  - Позиций на экспериментальной стратегии: ${positionsWithAdaptive}`);
      
      // Если есть позиции без тейк-профита, предлагаем их исправить
      if (positionsWithoutTP > 0) {
        console.log(`\n🔧 Для исправления позиций без тейк-профита выполните:`);
        console.log(`  wrangler deploy fix_experimental_bot.js`);
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Проверка завершена",
        total_positions: positionsResult.results.length,
        positions_without_tp: positionsWithoutTP,
        positions_with_classic: positionsWithClassic,
        positions_with_adaptive: positionsWithAdaptive,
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