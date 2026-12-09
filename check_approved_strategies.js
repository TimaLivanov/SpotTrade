// Скрипт для проверки утвержденных стратегий ID 5 и ID 9
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🔍 Проверка утвержденных стратегий ID 5 и ID 9...");
      
      // Получаем обе стратегии
      const strategiesResult = await env.DB.prepare(
        "SELECT id, name, kind, description, is_active, params FROM strategies WHERE id IN (5, 9) ORDER BY id"
      ).all();
      
      console.log(`Найдено стратегий: ${strategiesResult.results.length}`);
      
      if (strategiesResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: false,
          error: "Стратегии с ID 5 и/или 9 не найдены"
        }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      let classicStrategy = null;
      let adaptiveStrategy = null;
      
      // Определяем, какая из стратегия какая
      for (const strategy of strategiesResult.results) {
        console.log(`\n📊 Стратегия ID: ${strategy.id}`);
        console.log(`  Название: ${strategy.name}`);
        console.log(`  Тип: ${strategy.kind}`);
        console.log(`  Активна: ${strategy.is_active ? 'Да' : 'Нет'}`);
        console.log(`  Описание: ${strategy.description}`);
        
        const params = JSON.parse(strategy.params || '{}');
        
        // Проверяем наличие btcGate для определения типа стратегии
        if (params.indicators && params.indicators.adaptive && params.indicators.adaptive.btcGate === false) {
          adaptiveStrategy = strategy;
          console.log(`  🚀 Это экспериментальная стратегия (отключен фильтр BTC)`);
        } else if (params.kind === 'classic' || (!params.indicators || !params.indicators.adaptive)) {
          classicStrategy = strategy;
          console.log(`  🎯 Это классическая стратегия (фильтр BTC включен)`);
        }
        
        console.log(`  Параметры: ${JSON.stringify(params, null, 2)}`);
      }
      
      // Проверяем, что обе стратегии найдены
      if (!classicStrategy) {
        console.log(`\n❌ Классическая стратегия не найдена`);
      }
      
      if (!adaptiveStrategy) {
        console.log(`\n❌ Экспериментальная стратегия не найдена`);
      }
      
      // Проверяем боты, использующие эти стратегии
      console.log(`\n🤖 Проверка ботов, использующих эти стратегии...`);
      
      const botsResult = await env.DB.prepare(
        "SELECT id, name, strategy_id, is_active FROM bots WHERE strategy_id IN (5, 9) ORDER BY id"
      ).all();
      
      console.log(`Найдено ботов: ${botsResult.results.length}`);
      
      for (const bot of botsResult.results) {
        const strategy = strategiesResult.results.find(s => s.id === bot.strategy_id);
        console.log(`\n🤖 Бот: ${bot.name} (ID: ${bot.id})`);
        console.log(`  Стратегия: ${strategy ? strategy.name : 'Неизвестная'} (ID: ${bot.strategy_id})`);
        console.log(`  Активен: ${bot.is_active ? 'Да' : 'Нет'}`);
        
        if (strategy.id === 5) {
          console.log(`  🎯 Классическая стратегия`);
        } else if (strategy.id === 9) {
          console.log(`  🚀 Экспериментальная стратегия`);
        }
      }
      
      // Проверяем позиции, открытые этими ботами
      console.log(`\n📊 Проверка позиций, открытых этими ботами...`);
      
      const positionsResult = await env.DB.prepare(
        "SELECT p.id, p.symbol, p.amount, p.avg_price, p.stop_loss, p.take_profit, b.name as bot_name, s.name as strategy_name FROM positions p LEFT JOIN bots b ON p.bot_id = b.id LEFT JOIN strategies s ON b.strategy_id = s.id WHERE b.strategy_id IN (5, 9) AND p.status='open' AND p.amount > 0 ORDER BY p.created_at DESC"
      ).all();
      
      console.log(`Найдено открытых позиций: ${positionsResult.results.length}`);
      
      let positionsWithoutTP = 0;
      let positionsWithClassic = 0;
      let positionsWithAdaptive = 0;
      
      for (const pos of positionsResult.results) {
        console.log(`\n📊 Позиция ID: ${pos.id}`);
        console.log(`  Монета: ${pos.symbol}`);
        console.log(`  Бот: ${pos.bot_name}`);
        console.log(`  Стратегия: ${pos.strategy_name}`);
        console.log(`  Кол-во: ${pos.amount}`);
        console.log(`  Цена входа: ${pos.avg_price}`);
        console.log(`  Stop-loss: ${pos.stop_loss || "Не установлен"}`);
        console.log(`  Take-profit: ${pos.take_profit || "Не установлен"}`);
        
        if (!pos.take_profit || pos.take_profit === 0) {
          positionsWithoutTP++;
          console.log(`  ⚠️  Тейк-профит не установлен!`);
        }
        
        if (pos.strategy_name.includes('Classic') || pos.strategy_name.includes('Основная')) {
          positionsWithClassic++;
        } else if (pos.strategy_name.includes('Adaptive') || pos.strategy_name.includes('Экспериментальная')) {
          positionsWithAdaptive++;
        }
      }
      
      // Итоговая сводка
      console.log(`\n📈 Итоговая сводка:`);
      console.log(`  - Классическая стратегия: ${classicStrategy ? '✅ Найдена' : '❌ Не найдена'}`);
      console.log(`  - Экспериментальная стратегия: ${adaptiveStrategy ? '✅ Найдена' : '❌ Не найдена'}`);
      console.log(`  - Ботов с классической стратегией: ${botsResult.results.filter(b => b.strategy_id === (classicStrategy?.id)).length}`);
      console.log(`  - Ботов с экспериментальной стратегией: ${botsResult.results.filter(b => b.strategy_id === (adaptiveStrategy?.id)).length}`);
      console.log(`  - Позиций с классической стратегией: ${positionsWithClassic}`);
      console.log(`  - Позиций с экспериментальной стратегией: ${positionsWithAdaptive}`);
      console.log(`  - Позиций без тейк-профита: ${positionsWithoutTP}`);
      
      return new Response(JSON.stringify({
        success: true,
        message: "Проверка утвержденных стратегий завершена",
        strategies: {
          classic: classicStrategy,
          adaptive: adaptiveStrategy
        },
        bots: botsResult.results,
        positions: positionsResult.results,
        statistics: {
          total_bots: botsResult.results.length,
          total_positions: positionsResult.results.length,
          positions_without_tp: positionsWithoutTP,
          positions_with_classic: positionsWithClassic,
          positions_with_adaptive: positionsWithAdaptive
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